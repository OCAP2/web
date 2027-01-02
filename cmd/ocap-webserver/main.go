package main

import (
	"context"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/OCAP2/web/internal/conversion"
	"github.com/OCAP2/web/internal/frontend"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/precompresscli"
	"github.com/OCAP2/web/internal/server"
	"github.com/getkin/kin-openapi/openapi3"
	"github.com/go-fuego/fuego"
)

var (
	osExit  = os.Exit
	appFunc = app
)

func main() {
	osExit(runRoot(os.Args[1:], os.Stdout, os.Stderr, func() int {
		if err := appFunc(); err != nil {
			log.Printf("fatal: %v", err)
			return 1
		}
		return 0
	}))
}

type appDeps struct {
	newSetting      func() (server.Setting, error)
	newRepoOp       func(db, data string) (*server.RepoOperation, error)
	newRepoMarker   func(dir string) (*server.RepoMarker, error)
	newRepoAmmo     func(dir string) (*server.RepoAmmo, error)
	failInterrupted func(ctx context.Context, repo *server.RepoOperation) (int64, error)
	subFS           func(fsys fs.FS, dir string) (fs.FS, error)
	detectTools     func() maptool.ToolSet
	buildPipeline   func(maptool.ToolSet) func() *maptool.Pipeline
	precompress     server.PrecompressFunc
	notifySignal    func(c chan<- os.Signal, sig ...os.Signal)
	runServer       func(s *fuego.Server) error
}

func defaultAppDeps() appDeps {
	return appDeps{
		newSetting:      server.NewSetting,
		newRepoOp:       server.NewRepoOperationWithDataDir,
		newRepoMarker:   server.NewRepoMarker,
		newRepoAmmo:     server.NewRepoAmmo,
		failInterrupted: server.FailInterruptedStreams,
		subFS:           fs.Sub,
		detectTools:     maptool.DetectTools,
		buildPipeline: func(tools maptool.ToolSet) func() *maptool.Pipeline {
			return func() *maptool.Pipeline { return maptool.BuildGradMehPipeline(tools) }
		},
		precompress:  precompresscli.Backfill,
		notifySignal: signal.Notify,
		runServer:    func(s *fuego.Server) error { return s.Run() },
	}
}

func app() error {
	return runApp(defaultAppDeps())
}

func runApp(d appDeps) error {
	setting, err := d.newSetting()
	if err != nil {
		return fmt.Errorf("setting: %w", err)
	}

	// Configure structured JSON logging
	var logOutput io.Writer = os.Stdout
	var flog *os.File
	if setting.Logger {
		flog, err = os.OpenFile("ocap.log", os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666)
		if err != nil {
			return fmt.Errorf("open logger file: %w", err)
		}
		defer flog.Close()
		logOutput = io.MultiWriter(os.Stdout, flog)
	}

	// Set up slog with JSON handler for consistent logging
	logLevel, err := setting.SlogLevel()
	if err != nil {
		return err
	}
	logHandler := slog.NewJSONHandler(logOutput, &slog.HandlerOptions{Level: logLevel})
	slog.SetDefault(slog.New(logHandler))

	trustedProxies, err := server.ParseTrustedProxies(setting.TrustedProxies)
	if err != nil {
		return err
	}
	// Docker polls the healthcheck every 30s; keep it out of info-level logs.
	healthcheckPath := strings.TrimRight(setting.PrefixURL, "/") + "/api/healthcheck"

	operation, err := d.newRepoOp(setting.DB, setting.Data)
	if err != nil {
		return fmt.Errorf("operation: %w", err)
	}
	defer operation.Close()

	marker, err := d.newRepoMarker(setting.Markers)
	if err != nil {
		return fmt.Errorf("marker: %w", err)
	}

	ammo, err := d.newRepoAmmo(setting.Ammo)
	if err != nil {
		return fmt.Errorf("ammo: %w", err)
	}

	s := fuego.NewServer(
		fuego.WithAddr(setting.Listen),
		fuego.WithLogHandler(logHandler),
		// Replaced by server.AccessLogMiddleware.
		fuego.WithLoggingMiddleware(fuego.LoggingConfig{DisableRequest: true, DisableResponse: true}),
		// Each global middleware wraps the ones before it, so RealIP runs
		// first and the access log and handlers see the client address.
		fuego.WithGlobalMiddlewares(
			server.AccessLogMiddleware(healthcheckPath),
			server.RealIPMiddleware(trustedProxies, setting.RemoteIPHeaders),
		),
		fuego.WithoutAutoGroupTags(),
		fuego.WithSecurity(server.OpenAPISecuritySchemes),
		fuego.WithEngineOptions(
			fuego.WithOpenAPIConfig(fuego.OpenAPIConfig{
				SwaggerURL:       "/swagger",
				SpecURL:          "/swagger/openapi.json",
				PrettyFormatJSON: true,
				DisableLocalSave: true,
				UIHandler:        server.OpenAPIUIHandler,
				Info: &openapi3.Info{
					Title:       "OCAP2 Web API",
					Description: "Operation Capture And Playback — mission recording and replay API",
					Version:     server.BuildVersion,
				},
			}),
		),
	)

	// Apply HTTP server settings
	s.Server.ReadTimeout = setting.HttpServer.ReadTimeout
	s.Server.ReadHeaderTimeout = setting.HttpServer.ReadHeaderTimeout
	s.Server.WriteTimeout = setting.HttpServer.WriteTimeout
	s.Server.IdleTimeout = setting.HttpServer.IdleTimeout

	// Create conversion worker if enabled (before handler so we can pass it)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Cancel long-lived HTTP requests, including event subscriptions, before
	// waiting for the server to drain.
	s.Server.BaseContext = func(net.Listener) context.Context { return ctx }

	if n, err := d.failInterrupted(ctx, operation); err != nil {
		slog.Error("failed to mark interrupted streaming sessions", "error", err)
	} else if n > 0 {
		slog.Warn("marked recordings interrupted by a shutdown as failed", "count", n)
	}

	// Resolve static frontend filesystem
	var staticFS fs.FS
	if setting.Static != "" {
		staticFS = os.DirFS(setting.Static)
	} else {
		staticFS, err = d.subFS(frontend.DistFS, "dist")
		if err != nil {
			return fmt.Errorf("embedded frontend: %w", err)
		}
	}

	var handlerOpts []server.HandlerOption
	handlerOpts = append(handlerOpts, server.WithStaticFS(staticFS))

	interval, err := time.ParseDuration(setting.Conversion.Interval)
	if err != nil || interval <= 0 {
		interval = conversion.DefaultConfig().Interval
		log.Printf("Invalid conversion interval %q, using default %v", setting.Conversion.Interval, interval)
	}

	// The worker is built either way. Conversion is only one of the things it
	// does: the dashboard stats it derives (player count, kills, force
	// composition) come out of the manifest and are just as computable for a
	// recording that stays JSON forever.
	worker := conversion.NewWorker(
		operation,
		conversion.Config{
			DataDir:       setting.Data,
			Interval:      interval,
			BatchSize:     setting.Conversion.BatchSize,
			ChunkSize:     setting.Conversion.ChunkSize,
			RetryFailed:   setting.Conversion.Enabled && setting.Conversion.RetryFailed,
			ServerVersion: server.BuildVersion,
			ServerCommit:  server.BuildCommit,
		},
	)
	// Uploads and the agent API can both start conversions as soon as the
	// server serves requests, including when automatic conversion is off.
	worker.RecoverInterrupted(ctx)

	// Streamed recordings reach player search through the indexer; uploads
	// through conversion or the stats computer below.
	handlerOpts = append(handlerOpts, server.WithPlayerIndexer(worker))

	// The agent API analyzes recordings and runs the CLI's convert, reindex
	// and precompress commands through the same worker and backfill.
	handlerOpts = append(handlerOpts,
		server.WithRecordingWorker(worker),
		server.WithPrecompress(d.precompress),
		server.WithBackgroundContext(ctx),
	)

	if setting.Conversion.Enabled {
		// Pass worker to handler for event-driven conversion on upload
		handlerOpts = append(handlerOpts, server.WithConversionTrigger(worker))

		// Start background worker for retries and batch processing.
		// Its startup sequence already runs the stats backfill.
		go worker.Start(ctx)
	} else {
		// No conversion, so nothing else would ever fill in the stats: compute
		// them on upload, and sweep the recordings already stored without them.
		handlerOpts = append(handlerOpts, server.WithStatsComputer(worker))
		go worker.StartStatsBackfill(ctx)
	}

	// Auto-detect maptool: enable if all required tools are available.
	tools := d.detectTools()
	var stopMaptool = func() {}
	if missing := tools.MissingRequired(); len(missing) > 0 {
		names := make([]string, len(missing))
		for i, t := range missing {
			names[i] = t.Name
		}
		slog.Warn("maptool: disabled (missing required tools)", "missing", names)
	} else {
		for _, t := range tools {
			found := "not found"
			if t.Found {
				found = t.Path
			}
			slog.Info("maptool", "tool", t.Name, "status", found, "required", t.Required)
		}
		newPipeline := d.buildPipeline(tools)
		jm := maptool.NewJobManager(setting.Maps, newPipeline)
		stopMaptool = jm.Stop
		go jm.Start(ctx)
		handlerOpts = append(handlerOpts, server.WithMapTool(jm, tools, setting.Maps))
	}

	// Recordings stored before chat was masked are masked before they are
	// served, and swept once in the background.
	chatRedactor := server.NewChatRedactor(operation, setting.Data)
	handlerOpts = append(handlerOpts, server.WithChatRedactor(chatRedactor))
	go chatRedactor.Backfill(ctx)

	handler := server.NewHandler(s, operation, marker, ammo, setting, handlerOpts...)

	quit := make(chan os.Signal, 1)
	d.notifySignal(quit, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(quit)
	shutdown := make(chan struct{})
	go func() {
		defer close(shutdown)
		select {
		case <-quit:
			handler.StopAgentJobs()
			stopMaptool()
			cancel()
			s.Shutdown(context.Background())
		case <-ctx.Done():
		}
	}()
	defer func() {
		// Run may return while Shutdown is still draining HTTP handlers. Both
		// the handlers and admitted jobs must finish before SQLite closes.
		handler.StopAgentJobs()
		stopMaptool()
		cancel()
		<-shutdown
		handler.WaitForAgentJobs()
	}()

	return d.runServer(s)
}
