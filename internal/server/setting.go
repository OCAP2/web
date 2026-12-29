package server

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/spf13/viper"
)

type Setting struct {
	Listen     string     `json:"listen" yaml:"listen"`
	PrefixURL  string     `json:"prefixURL" yaml:"prefixURL"`
	Secret     string     `json:"secret" yaml:"secret"`
	DB         string     `json:"db" yaml:"db"`
	Markers    string     `json:"markers" yaml:"markers"`
	Ammo       string     `json:"ammo" yaml:"ammo"`
	Fonts      string     `json:"fonts" yaml:"fonts"`
	Maps       string          `json:"maps" yaml:"maps"`
	Munitions  MunitionsConfig `json:"munitions" yaml:"munitions"`
	Buildings  BuildingsConfig `json:"buildings" yaml:"buildings"`
	Data       string          `json:"data" yaml:"data"`
	Static     string     `json:"static" yaml:"static"`
	Tmp        string     `json:"tmp" yaml:"tmp"`
	Logger     bool       `json:"logger" yaml:"logger"`
	LogLevel   string     `json:"logLevel" yaml:"logLevel"`
	Customize  Customize  `json:"customize" yaml:"customize"`
	Conversion Conversion `json:"conversion" yaml:"conversion"`
	Streaming  Streaming  `json:"streaming" yaml:"streaming"`
	Auth       Auth       `json:"auth" yaml:"auth"`
	HttpServer HttpServer `json:"httpServer" yaml:"httpServer"`
	CORS       CORSConfig `json:"cors" yaml:"cors"`
	API        APIConfig  `json:"api" yaml:"api"`

	// TrustedProxies lists the reverse proxies (IPs or CIDR ranges) whose
	// RemoteIPHeaders are believed. Empty: headers are ignored.
	TrustedProxies  []string `json:"trustedProxies" yaml:"trustedProxies"`
	RemoteIPHeaders []string `json:"remoteIPHeaders" yaml:"remoteIPHeaders"`
}

// MunitionsConfig controls the optional munitions-catalogs folder and whether
// explosive blast-radius metadata and ballistic bullet-speed metadata are loaded.
type MunitionsConfig struct {
	Dir        string `json:"dir" yaml:"dir"`
	Explosives bool   `json:"explosives" yaml:"explosives"`
	Ballistics bool   `json:"ballistics" yaml:"ballistics"`
}

// BuildingsConfig controls the optional building-catalogs folder for 3D terrain models.
type BuildingsConfig struct {
	Dir string `json:"dir" yaml:"dir"`
}

type Conversion struct {
	Enabled     bool   `json:"enabled" yaml:"enabled"`
	Interval    string `json:"interval" yaml:"interval"`
	BatchSize   int    `json:"batchSize" yaml:"batchSize"`
	ChunkSize   uint32 `json:"chunkSize" yaml:"chunkSize"`
	RetryFailed bool   `json:"retryFailed" yaml:"retryFailed"`
}

type Customize struct {
	Enabled          bool              `json:"enabled" yaml:"enabled"`
	WebsiteURL       string            `json:"websiteURL" yaml:"websiteURL"`
	WebsiteLogo      string            `json:"websiteLogo" yaml:"websiteLogo"`
	WebsiteLogoSize  string            `json:"websiteLogoSize" yaml:"websiteLogoSize"`
	DisableKillCount bool              `json:"disableKillCount" yaml:"disableKillCount"`
	HideMapFilters   bool              `json:"hideMapFilters" yaml:"hideMapFilters"`
	HeaderTitle      string            `json:"headerTitle" yaml:"headerTitle"`
	HeaderSubtitle   string            `json:"headerSubtitle" yaml:"headerSubtitle"`
	PageTitle        string            `json:"pageTitle" yaml:"pageTitle"`
	CSSOverrides     map[string]string `json:"cssOverrides,omitempty" yaml:"cssOverrides"`
}

type Auth struct {
	Mode          string        `json:"mode" yaml:"mode"`
	SessionTTL    time.Duration `json:"sessionTTL" yaml:"sessionTTL"`
	AdminSteamIDs []string      `json:"adminSteamIds" yaml:"adminSteamIds"`
	SteamAPIKey   string        `json:"steamApiKey" yaml:"steamApiKey"`
	Password      string        `json:"password" yaml:"password"`
	// SessionSecret signs login tokens. Empty: the server generates a key
	// and keeps it in a private file next to its database. It must differ from the producer
	// secret, the viewer password, and configured viewer API keys.
	SessionSecret string `json:"sessionSecret" yaml:"sessionSecret"`
}

type Streaming struct {
	Enabled      bool          `json:"enabled" yaml:"enabled"`
	PingInterval time.Duration `json:"pingInterval" yaml:"pingInterval"`
	PingTimeout  time.Duration `json:"pingTimeout" yaml:"pingTimeout"`
	// ResumeGrace is how long a resumable mission waits for its producer to
	// reconnect before it is saved as partial.
	ResumeGrace time.Duration `json:"resumeGrace" yaml:"resumeGrace"`
	// AckInterval is how often received envelopes are acknowledged to a
	// resumable producer.
	AckInterval time.Duration `json:"ackInterval" yaml:"ackInterval"`
	// MaxSessions limits missions ingested at once; each holds its history
	// in memory. A producer turned away retries. 0 means no limit.
	MaxSessions int `json:"maxSessions" yaml:"maxSessions"`
	// ProtobufOnly stores a native v2 recording without its v1 .json.gz copy
	// and debug manifest.json. Its v1 JSON download is generated on request.
	ProtobufOnly bool `json:"protobufOnly" yaml:"protobufOnly"`
	// DisableV1Fallback fails a save whose v2 recording cannot be written,
	// instead of keeping the mission as v1 JSON: the producer gets no
	// acknowledgement, the operation is marked failed, and a resumable
	// producer sends the mission again.
	DisableV1Fallback bool `json:"disableV1Fallback" yaml:"disableV1Fallback"`
}

// APIConfig configures the agent API and the keys that scripts and
// assistants authenticate with instead of a browser login.
type APIConfig struct {
	// Enabled serves the agent API under /api/v1/agent and its /llms.txt guide.
	Enabled bool `json:"enabled" yaml:"enabled"`
	// AdminKeys grant the admin role on every admin route. They are a separate
	// credential from secret, which only recording producers send.
	AdminKeys []string `json:"adminKeys" yaml:"adminKeys"`
	// ViewerKeys grant the viewer role, which matters in a non-public auth mode.
	ViewerKeys []string `json:"viewerKeys" yaml:"viewerKeys"`
	// PublicURL is the server's address as clients reach it, prefix
	// included, for absolute links in webhook payloads. Empty leaves those
	// links relative.
	PublicURL string `json:"publicURL" yaml:"publicURL"`
	// MapImportDir is the directory import_map takes exports from. Empty
	// turns the tool off: a caller must not reach the rest of the disk.
	MapImportDir string `json:"mapImportDir" yaml:"mapImportDir"`
	// RateLimit bounds the agent API calls of each caller.
	RateLimit APIRateLimit `json:"rateLimit" yaml:"rateLimit"`
	// Webhooks receive recording events as signed JSON POSTs.
	Webhooks []APIWebhook `json:"webhooks" yaml:"webhooks"`
	// EventInterval is how often the recording list is checked for the
	// changes the event stream and webhooks report.
	EventInterval time.Duration `json:"eventInterval" yaml:"eventInterval"`
	// AuditRetention is how long the audit log keeps an entry.
	AuditRetention time.Duration `json:"auditRetention" yaml:"auditRetention"`
}

// APIRateLimit is a per-caller budget of agent API calls. 0 disables a limit.
type APIRateLimit struct {
	// PerMinute bounds all calls of one caller.
	PerMinute int `json:"perMinute" yaml:"perMinute"`
	// ExpensivePerMinute also bounds the calls that read a whole recording.
	ExpensivePerMinute int `json:"expensivePerMinute" yaml:"expensivePerMinute"`
}

// APIWebhook is an endpoint recording events are posted to.
type APIWebhook struct {
	URL string `json:"url" yaml:"url"`
	// Secret signs each delivery: X-OCAP-Signature is sha256= and the
	// hex HMAC-SHA256 of the body with it.
	Secret string `json:"secret" yaml:"secret"`
	// Events limits the deliveries to these event types; empty sends all.
	Events []string `json:"events" yaml:"events"`
}

// minAPIKeyLength keeps API keys out of reach of guessing.
const minAPIKeyLength = 16

type CORSConfig struct {
	AllowedOrigins []string `json:"allowedOrigins" yaml:"allowedOrigins"`
}

type HttpServer struct {
	ReadTimeout       time.Duration `json:"readTimeout" yaml:"readTimeout"`
	ReadHeaderTimeout time.Duration `json:"readHeaderTimeout" yaml:"readHeaderTimeout"`
	WriteTimeout      time.Duration `json:"writeTimeout" yaml:"writeTimeout"`
	IdleTimeout       time.Duration `json:"idleTimeout" yaml:"idleTimeout"`
}

var settingAbs = filepath.Abs

func NewSetting() (setting Setting, err error) {
	viper.AutomaticEnv()
	viper.SetEnvPrefix("ocap")
	viper.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	viper.SetConfigName("option")
	viper.SetConfigName("setting")

	viper.SetConfigType("json")
	viper.SetConfigType("yaml")

	viper.AddConfigPath("/etc/ocap")
	viper.AddConfigPath("$HOME/.ocap")
	viper.AddConfigPath(".")

	viper.SetDefault("listen", "127.0.0.1:5000")
	viper.SetDefault("prefixURL", "")
	viper.SetDefault("secret", "")
	viper.SetDefault("db", "data.db")
	viper.SetDefault("markers", "assets/markers")
	viper.SetDefault("ammo", "assets/ammo")
	viper.SetDefault("fonts", "assets/fonts")
	viper.SetDefault("maps", "maps")
	viper.SetDefault("munitions.dir", "munitions-catalogs")
	viper.SetDefault("munitions.explosives", true)
	viper.SetDefault("munitions.ballistics", true)
	viper.SetDefault("buildings.dir", "building-catalogs")
	viper.SetDefault("data", "data")
	viper.SetDefault("static", "")
	viper.SetDefault("tmp", "")
	viper.SetDefault("logger", false)
	viper.SetDefault("logLevel", "info")
	viper.SetDefault("trustedProxies", []string{})
	viper.SetDefault("remoteIPHeaders", DefaultRemoteIPHeaders)
	viper.SetDefault("customize.enabled", false)
	viper.SetDefault("customize.websiteURL", "")
	viper.SetDefault("customize.websiteLogo", "")
	viper.SetDefault("customize.websiteLogoSize", "32px")
	viper.SetDefault("customize.disableKillCount", false)
	viper.SetDefault("customize.hideMapFilters", false)
	viper.SetDefault("customize.headerTitle", "")
	viper.SetDefault("customize.headerSubtitle", "")
	viper.SetDefault("customize.pageTitle", "")
	viper.SetDefault("conversion.enabled", false)
	viper.SetDefault("conversion.interval", "5m")
	viper.SetDefault("conversion.batchSize", 1)
	viper.SetDefault("conversion.chunkSize", 300)

	viper.SetDefault("conversion.retryFailed", false)
	viper.SetDefault("streaming.enabled", false)
	viper.SetDefault("streaming.pingInterval", "30s")
	viper.SetDefault("streaming.pingTimeout", "10s")
	viper.SetDefault("streaming.resumeGrace", "5m")
	viper.SetDefault("streaming.ackInterval", "1s")
	viper.SetDefault("streaming.maxSessions", 0)
	viper.SetDefault("streaming.protobufOnly", false)
	viper.SetDefault("streaming.disableV1Fallback", false)
	viper.SetDefault("auth.sessionTTL", "24h")
	viper.SetDefault("auth.adminSteamIds", []string{})
	viper.SetDefault("auth.steamApiKey", "")
	viper.SetDefault("auth.mode", "public")
	viper.SetDefault("auth.password", "")
	viper.SetDefault("auth.sessionSecret", "")

	viper.SetDefault("api.enabled", true)
	viper.SetDefault("api.adminKeys", []string{})
	viper.SetDefault("api.viewerKeys", []string{})
	viper.SetDefault("api.publicURL", "")
	viper.SetDefault("api.mapImportDir", "")
	viper.SetDefault("api.rateLimit.perMinute", 120)
	viper.SetDefault("api.rateLimit.expensivePerMinute", 20)
	viper.SetDefault("api.webhooks", []APIWebhook{})
	viper.SetDefault("api.eventInterval", "10s")
	viper.SetDefault("api.auditRetention", "2160h")

	viper.SetDefault("cors.allowedOrigins", []string{})
	viper.SetDefault("httpServer.readTimeout", "120s")
	viper.SetDefault("httpServer.readHeaderTimeout", "30s")
	viper.SetDefault("httpServer.writeTimeout", "120s")
	viper.SetDefault("httpServer.idleTimeout", "120s")

	if err = viper.ReadInConfig(); err != nil {
		if _, ok := err.(viper.ConfigFileNotFoundError); !ok {
			return
		}
		err = nil
	}

	// Viper can't decode a JSON string env var into a list of structs
	// either, so OCAP_API_WEBHOOKS is parsed here and set as the value.
	if raw := os.Getenv("OCAP_API_WEBHOOKS"); raw != "" {
		var hooks []map[string]any
		if err = json.Unmarshal([]byte(raw), &hooks); err != nil {
			return setting, fmt.Errorf("parse OCAP_API_WEBHOOKS: %w", err)
		}
		viper.Set("api.webhooks", hooks)
	}

	if err = viper.Unmarshal(&setting); err != nil {
		return
	}

	if err = validateAuthConfig(setting.Auth); err != nil {
		return
	}

	if _, err = setting.SlogLevel(); err != nil {
		return
	}

	if _, err = ParseTrustedProxies(setting.TrustedProxies); err != nil {
		return
	}

	// Viper can't unmarshal a JSON string env var into map[string]string,
	// so parse OCAP_CUSTOMIZE_CSSOVERRIDES manually if set. Env var takes
	// precedence over config file.
	if raw := os.Getenv("OCAP_CUSTOMIZE_CSSOVERRIDES"); raw != "" {
		var m map[string]string
		if err = json.Unmarshal([]byte(raw), &m); err != nil {
			return setting, fmt.Errorf("parse OCAP_CUSTOMIZE_CSSOVERRIDES: %w", err)
		}
		setting.Customize.CSSOverrides = m
	}
	if err = os.MkdirAll(setting.Data, 0755); err != nil {
		return setting, fmt.Errorf("create data directory: %w", err)
	}
	db, err := sqliteFilePath(setting.DB)
	if err != nil {
		return setting, fmt.Errorf("db: %w", err)
	}
	if db != "" {
		if err = os.MkdirAll(filepath.Dir(db), 0755); err != nil {
			return setting, fmt.Errorf("create database directory: %w", err)
		}
	}
	if err = os.MkdirAll(setting.Maps, 0755); err != nil {
		return setting, fmt.Errorf("create maps directory: %w", err)
	}
	if err = setting.validateDatabaseLocation(db); err != nil {
		return setting, err
	}

	// One redirect covers every maptool scratch site: Go temp (os.TempDir()
	// re-reads TMPDIR per call) and gdal/tippecanoe subprocess scratch (they
	// inherit the env; gdal also honors CPL_TMPDIR). Must be absolute —
	// subprocesses run in a different cwd (runCmdDir), so a relative TMPDIR
	// would resolve against the wrong dir.
	if setting.Tmp != "" {
		if setting.Tmp, err = settingAbs(setting.Tmp); err != nil {
			return setting, fmt.Errorf("resolve tmp directory: %w", err)
		}
		if err = os.MkdirAll(setting.Tmp, 0755); err != nil {
			return setting, fmt.Errorf("create tmp directory: %w", err)
		}
		os.Setenv("TMPDIR", setting.Tmp)
		os.Setenv("CPL_TMPDIR", setting.Tmp)
	}

	if setting.Secret == "" || setting.Secret == "same-secret" {
		return setting, fmt.Errorf("change the `secret` value to your own")
	}

	if setting.Auth.Mode == "password" && setting.Auth.Password == setting.Secret {
		return setting, fmt.Errorf("auth.password must differ from secret: viewers hold it, and secret lets a producer write recordings")
	}

	if key := setting.Auth.SessionSecret; key != "" {
		switch {
		case key == setting.Secret:
			return setting, fmt.Errorf("auth.sessionSecret must differ from secret, which recording producers hold")
		case key == setting.Auth.Password:
			return setting, fmt.Errorf("auth.sessionSecret must differ from auth.password")
		case slices.Contains(setting.API.ViewerKeys, key):
			return setting, fmt.Errorf("auth.sessionSecret must differ from api.viewerKeys")
		}
	}

	err = validateAPIConfig(setting.API, setting.Secret, setting.Auth.Password)
	return
}

// validateAPIConfig rejects API keys that are short, padded, reused across
// roles or equal to the producer secret or viewer password, so one leaked
// credential never carries another's role.
func validateAPIConfig(api APIConfig, secret, viewerPassword string) error {
	seen := map[string]string{}
	for _, set := range []struct {
		name string
		keys []string
	}{{"api.adminKeys", api.AdminKeys}, {"api.viewerKeys", api.ViewerKeys}} {
		for i, key := range set.keys {
			switch {
			case len(key) < minAPIKeyLength:
				return fmt.Errorf("%s[%d] must be at least %d characters", set.name, i, minAPIKeyLength)
			case strings.IndexFunc(key, unicode.IsSpace) >= 0:
				return fmt.Errorf("%s[%d] must not contain whitespace", set.name, i)
			case key == secret:
				return fmt.Errorf("%s[%d] must differ from secret, which only recording producers use", set.name, i)
			case set.name == "api.adminKeys" && viewerPassword != "" && key == viewerPassword:
				return fmt.Errorf("%s[%d] must differ from auth.password, which viewers hold", set.name, i)
			}
			if other, dup := seen[key]; dup {
				return fmt.Errorf("%s[%d] repeats a key already listed in %s", set.name, i, other)
			}
			seen[key] = set.name
		}
	}
	if api.RateLimit.PerMinute < 0 || api.RateLimit.ExpensivePerMinute < 0 {
		return fmt.Errorf("api.rateLimit values must not be negative")
	}
	if api.EventInterval != 0 && api.EventInterval < time.Second {
		return fmt.Errorf("api.eventInterval must be at least 1s, or 0 for the default")
	}
	if api.AuditRetention < 0 {
		return fmt.Errorf("api.auditRetention must not be negative")
	}
	if api.PublicURL != "" {
		if u, err := url.Parse(api.PublicURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.ForceQuery || u.RawQuery != "" || strings.Contains(api.PublicURL, "#") {
			return fmt.Errorf("api.publicURL must be an absolute http or https URL without credentials, query or fragment")
		}
	}
	for i, hook := range api.Webhooks {
		if u, err := url.Parse(hook.URL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return fmt.Errorf("api.webhooks[%d].url must be an absolute http or https URL", i)
		}
		for _, event := range hook.Events {
			if !slices.Contains(recordingEventTypes, event) {
				return fmt.Errorf("api.webhooks[%d].events: unknown event %q; known events: %s", i, event, strings.Join(recordingEventTypes, ", "))
			}
		}
	}
	return nil
}

// SlogLevel parses LogLevel: debug, info, warn or error.
func (s Setting) SlogLevel() (slog.Level, error) {
	var level slog.Level
	if err := level.UnmarshalText([]byte(s.LogLevel)); err != nil {
		return level, fmt.Errorf("logLevel %q is not valid, must be one of: debug, info, warn, error", s.LogLevel)
	}
	return level, nil
}

func validateAuthConfig(auth Auth) error {
	validModes := []string{"public", "password", "steam", "steamAllowlist"}
	if !slices.Contains(validModes, auth.Mode) {
		return fmt.Errorf("auth.mode %q is not valid, must be one of: %s", auth.Mode, strings.Join(validModes, ", "))
	}
	switch auth.Mode {
	case "password":
		if auth.Password == "" {
			return fmt.Errorf("auth.mode %q requires auth.password to be set", auth.Mode)
		}
	}
	return nil
}
