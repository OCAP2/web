package server

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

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
	Maps       string     `json:"maps" yaml:"maps"`
	Data       string     `json:"data" yaml:"data"`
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

	// TrustedProxies lists the reverse proxies (IPs or CIDR ranges) whose
	// RemoteIPHeaders are believed. Empty: headers are ignored.
	TrustedProxies  []string `json:"trustedProxies" yaml:"trustedProxies"`
	RemoteIPHeaders []string `json:"remoteIPHeaders" yaml:"remoteIPHeaders"`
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
	if err = os.MkdirAll(filepath.Dir(setting.DB), 0755); err != nil {
		return setting, fmt.Errorf("create database directory: %w", err)
	}
	if err = os.MkdirAll(setting.Maps, 0755); err != nil {
		return setting, fmt.Errorf("create maps directory: %w", err)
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

	return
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
