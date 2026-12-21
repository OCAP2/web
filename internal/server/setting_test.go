package server

import (
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/spf13/viper"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNewSetting_ConfigFile(t *testing.T) {
	// Reset viper between tests
	defer viper.Reset()

	t.Run("valid config with proper secret", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"listen": "0.0.0.0:8080",
			"secret": "my-secure-secret-123",
			"prefixURL": "/sub/",
			"db": "custom.db",
			"logger": true
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.Equal(t, "0.0.0.0:8080", setting.Listen)
		assert.Equal(t, "my-secure-secret-123", setting.Secret)
		assert.Equal(t, "/sub/", setting.PrefixURL)
		assert.Equal(t, "custom.db", setting.DB)
		assert.True(t, setting.Logger)
	})

	t.Run("empty secret fails", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"listen": "127.0.0.1:5000",
			"secret": ""
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		_, err = NewSetting()
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "secret")
	})

	t.Run("same-secret placeholder fails", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"listen": "127.0.0.1:5000",
			"secret": "same-secret"
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		_, err = NewSetting()
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "secret")
	})

	t.Run("default values applied", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		// Minimal config with only required secret
		configContent := `{
			"secret": "valid-secret-value"
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		// Check defaults
		assert.Equal(t, "127.0.0.1:5000", setting.Listen)
		assert.Equal(t, "", setting.PrefixURL)
		assert.Equal(t, "data.db", setting.DB)
		assert.Equal(t, "assets/markers", setting.Markers)
		assert.Equal(t, "assets/ammo", setting.Ammo)
		assert.Equal(t, "maps", setting.Maps)
		assert.Equal(t, "data", setting.Data)
		assert.Equal(t, "", setting.Static)
		assert.Equal(t, "", setting.Tmp)
		assert.False(t, setting.Logger)
	})

	t.Run("conversion defaults", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"secret": "valid-secret-value"
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.False(t, setting.Conversion.Enabled)
		assert.Equal(t, "5m", setting.Conversion.Interval)
		assert.Equal(t, 1, setting.Conversion.BatchSize)
		assert.Equal(t, uint32(300), setting.Conversion.ChunkSize)
	})

	t.Run("customize defaults", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"secret": "valid-secret-value"
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.Equal(t, "32px", setting.Customize.WebsiteLogoSize)
		assert.Empty(t, setting.Customize.WebsiteURL)
		assert.Empty(t, setting.Customize.WebsiteLogo)
		assert.False(t, setting.Customize.DisableKillCount)
		assert.False(t, setting.Customize.HideMapFilters)
	})

	t.Run("customize values from config", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"secret": "valid-secret-value",
			"customize": {
				"websiteURL": "https://example.com",
				"websiteLogo": "/logo.png",
				"websiteLogoSize": "64px",
				"disableKillCount": true,
				"hideMapFilters": true,
				"headerTitle": "My Community",
				"headerSubtitle": "After Action Reviews"
			}
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.Equal(t, "https://example.com", setting.Customize.WebsiteURL)
		assert.Equal(t, "/logo.png", setting.Customize.WebsiteLogo)
		assert.Equal(t, "64px", setting.Customize.WebsiteLogoSize)
		assert.True(t, setting.Customize.DisableKillCount)
		assert.True(t, setting.Customize.HideMapFilters)
		assert.Equal(t, "My Community", setting.Customize.HeaderTitle)
		assert.Equal(t, "After Action Reviews", setting.Customize.HeaderSubtitle)
	})

	t.Run("cssOverrides from config file", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"secret": "valid-secret-value",
			"customize": {
				"cssOverrides": {
					"--accent-blue": "#FF6600",
					"--side-blufor": "#00FF88"
				}
			}
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.Equal(t, map[string]string{
			"--accent-blue": "#FF6600",
			"--side-blufor": "#00FF88",
		}, setting.Customize.CSSOverrides)
	})

	t.Run("conversion values from config", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.json")
		configContent := `{
			"secret": "valid-secret-value",
			"conversion": {
				"enabled": true,
				"interval": "10m",
				"batchSize": 5,
				"chunkSize": 500
			}
		}`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.True(t, setting.Conversion.Enabled)
		assert.Equal(t, "10m", setting.Conversion.Interval)
		assert.Equal(t, 5, setting.Conversion.BatchSize)
		assert.Equal(t, uint32(500), setting.Conversion.ChunkSize)
	})

	t.Run("YAML config format", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "setting.yaml")
		configContent := `
listen: "0.0.0.0:9000"
secret: "yaml-secret-value"
prefixURL: "/replay/"
logger: true
`
		err := os.WriteFile(configPath, []byte(configContent), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dir)

		setting, err := NewSetting()
		require.NoError(t, err)

		assert.Equal(t, "0.0.0.0:9000", setting.Listen)
		assert.Equal(t, "yaml-secret-value", setting.Secret)
		assert.Equal(t, "/replay/", setting.PrefixURL)
		assert.True(t, setting.Logger)
	})
}

func TestNewSetting_EnvVars(t *testing.T) {
	// Create a minimal config file (required for viper.ReadInConfig)
	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	configContent := `{"secret": "base-secret"}`
	err := os.WriteFile(configPath, []byte(configContent), 0644)
	require.NoError(t, err)

	t.Run("OCAP_SECRET env var", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		os.Setenv("OCAP_SECRET", "env-secret-value")
		defer os.Unsetenv("OCAP_SECRET")

		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, "env-secret-value", setting.Secret)
	})

	t.Run("OCAP_LISTEN env var", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		os.Setenv("OCAP_SECRET", "env-secret")
		os.Setenv("OCAP_LISTEN", "0.0.0.0:3000")
		defer os.Unsetenv("OCAP_SECRET")
		defer os.Unsetenv("OCAP_LISTEN")

		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, "0.0.0.0:3000", setting.Listen)
	})

	t.Run("OCAP_DB env var", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		dbPath := filepath.Join(t.TempDir(), "db", "custom.db")
		os.Setenv("OCAP_SECRET", "env-secret")
		os.Setenv("OCAP_DB", dbPath)
		defer os.Unsetenv("OCAP_SECRET")
		defer os.Unsetenv("OCAP_DB")

		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, dbPath, setting.DB)
		_, err = os.Stat(filepath.Dir(dbPath))
		require.NoError(t, err, "database directory should have been created")
	})

	t.Run("OCAP_HTTPSERVER_READTIMEOUT env var", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		os.Setenv("OCAP_HTTPSERVER_READTIMEOUT", "60s")
		defer os.Unsetenv("OCAP_HTTPSERVER_READTIMEOUT")

		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, 60*time.Second, setting.HttpServer.ReadTimeout)
	})

	t.Run("OCAP_CUSTOMIZE_CSSOVERRIDES env var", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		os.Setenv("OCAP_SECRET", "env-secret")
		os.Setenv("OCAP_CUSTOMIZE_CSSOVERRIDES", `{"--accent-blue":"#FF6600","--bg-dark":"#111"}`)
		defer os.Unsetenv("OCAP_SECRET")
		defer os.Unsetenv("OCAP_CUSTOMIZE_CSSOVERRIDES")

		setting, err := NewSetting()
		require.NoError(t, err)
		assert.Equal(t, map[string]string{
			"--accent-blue": "#FF6600",
			"--bg-dark":     "#111",
		}, setting.Customize.CSSOverrides)
	})

	t.Run("OCAP_CUSTOMIZE_CSSOVERRIDES env var overrides config file", func(t *testing.T) {
		// Config file has cssOverrides; env var should take precedence
		dirOverride := t.TempDir()
		err := os.WriteFile(filepath.Join(dirOverride, "setting.json"), []byte(`{
			"secret": "env-secret",
			"customize": {
				"cssOverrides": {"--bg-dark": "#000", "--accent-primary": "#aaa"}
			}
		}`), 0644)
		require.NoError(t, err)

		viper.Reset()
		viper.AddConfigPath(dirOverride)

		os.Setenv("OCAP_SECRET", "env-secret")
		os.Setenv("OCAP_CUSTOMIZE_CSSOVERRIDES", `{"--bg-dark":"#fff"}`)
		defer os.Unsetenv("OCAP_SECRET")
		defer os.Unsetenv("OCAP_CUSTOMIZE_CSSOVERRIDES")

		setting, err := NewSetting()
		require.NoError(t, err)
		// Env var completely replaces config file value
		assert.Equal(t, map[string]string{"--bg-dark": "#fff"}, setting.Customize.CSSOverrides)
	})

	t.Run("OCAP_CUSTOMIZE_CSSOVERRIDES invalid JSON fails", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		os.Setenv("OCAP_SECRET", "env-secret")
		os.Setenv("OCAP_CUSTOMIZE_CSSOVERRIDES", `not-json`)
		defer os.Unsetenv("OCAP_SECRET")
		defer os.Unsetenv("OCAP_CUSTOMIZE_CSSOVERRIDES")

		_, err := NewSetting()
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "OCAP_CUSTOMIZE_CSSOVERRIDES")
	})

	t.Run("nested env vars with underscore", func(t *testing.T) {
		viper.Reset()
		viper.AddConfigPath(dir)

		os.Setenv("OCAP_SECRET", "env-secret")
		os.Setenv("OCAP_CONVERSION_ENABLED", "true")
		os.Setenv("OCAP_CONVERSION_CHUNKSIZE", "600")
		defer os.Unsetenv("OCAP_SECRET")
		defer os.Unsetenv("OCAP_CONVERSION_ENABLED")
		defer os.Unsetenv("OCAP_CONVERSION_CHUNKSIZE")

		setting, err := NewSetting()
		require.NoError(t, err)
		assert.True(t, setting.Conversion.Enabled)
		assert.Equal(t, uint32(600), setting.Conversion.ChunkSize)
	})
}

func TestNewSetting_Tmp(t *testing.T) {
	defer viper.Reset()

	// NewSetting mutates process-global TMPDIR/CPL_TMPDIR; restore so it does
	// not leak into other tests (t.TempDir itself honors TMPDIR).
	oldTmpdir, hadTmpdir := os.LookupEnv("TMPDIR")
	oldCPL, hadCPL := os.LookupEnv("CPL_TMPDIR")
	defer func() {
		restoreEnv("TMPDIR", oldTmpdir, hadTmpdir)
		restoreEnv("CPL_TMPDIR", oldCPL, hadCPL)
	}()

	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	require.NoError(t, os.WriteFile(configPath, []byte(`{"secret": "base-secret"}`), 0644))

	viper.Reset()
	viper.AddConfigPath(dir)

	tmpDir := filepath.Join(t.TempDir(), "scratch")
	os.Setenv("OCAP_TMP", tmpDir)
	defer os.Unsetenv("OCAP_TMP")

	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, tmpDir, setting.Tmp)
	info, statErr := os.Stat(tmpDir)
	require.NoError(t, statErr, "tmp directory should have been created")
	assert.True(t, info.IsDir())
	assert.Equal(t, tmpDir, os.Getenv("TMPDIR"), "TMPDIR should point at OCAP_TMP")
	assert.Equal(t, tmpDir, os.Getenv("CPL_TMPDIR"), "CPL_TMPDIR should point at OCAP_TMP")
}

func restoreEnv(key, val string, had bool) {
	if had {
		os.Setenv(key, val)
	} else {
		os.Unsetenv(key)
	}
}

func TestNewSetting_TmpRelative(t *testing.T) {
	defer viper.Reset()

	oldTmpdir, hadTmpdir := os.LookupEnv("TMPDIR")
	oldCPL, hadCPL := os.LookupEnv("CPL_TMPDIR")
	defer func() {
		restoreEnv("TMPDIR", oldTmpdir, hadTmpdir)
		restoreEnv("CPL_TMPDIR", oldCPL, hadCPL)
	}()

	// Run from a temp cwd so a relative OCAP_TMP resolves there (and the created
	// dir is cleaned up) instead of polluting the package directory.
	work := t.TempDir()
	oldWd, err := os.Getwd()
	require.NoError(t, err)
	require.NoError(t, os.Chdir(work))
	defer os.Chdir(oldWd)

	require.NoError(t, os.WriteFile(filepath.Join(work, "setting.json"), []byte(`{"secret": "base-secret"}`), 0644))

	viper.Reset()
	viper.AddConfigPath(work)

	os.Setenv("OCAP_TMP", "rel-scratch")
	defer os.Unsetenv("OCAP_TMP")

	setting, err := NewSetting()
	require.NoError(t, err)

	assert.True(t, filepath.IsAbs(setting.Tmp), "relative OCAP_TMP should be made absolute, got %q", setting.Tmp)
	assert.Equal(t, setting.Tmp, os.Getenv("TMPDIR"))
	info, statErr := os.Stat(setting.Tmp)
	require.NoError(t, statErr, "resolved tmp directory should exist")
	assert.True(t, info.IsDir())
}

func TestSetting_AuthSessionTTL(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	err := os.WriteFile(configPath, []byte(`{
		"secret": "test-secret-value",
		"auth": {
			"sessionTTL": "2h"
		}
	}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, 2*time.Hour, setting.Auth.SessionTTL)
}

func TestSetting_AuthSessionTTL_Default(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	err := os.WriteFile(configPath, []byte(`{"secret": "test-secret-value"}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, 24*time.Hour, setting.Auth.SessionTTL)
}

func TestSetting_AuthAdminSteamIDs(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	err := os.WriteFile(configPath, []byte(`{
		"secret": "test-secret-value",
		"auth": {
			"adminSteamIds": ["76561198012345678", "76561198087654321"]
		}
	}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, []string{"76561198012345678", "76561198087654321"}, setting.Auth.AdminSteamIDs)
}

func TestSetting_AuthSteamAPIKey(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	err := os.WriteFile(configPath, []byte(`{
		"secret": "test-secret-value",
		"auth": {
			"steamApiKey": "ABCDEF0123456789"
		}
	}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, "ABCDEF0123456789", setting.Auth.SteamAPIKey)
}

func TestSetting_HttpServer(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	configPath := filepath.Join(dir, "setting.json")
	err := os.WriteFile(configPath, []byte(`{
		"secret": "test-secret-value",
		"httpServer": {
			"readTimeout": "110s",
			"readHeaderTimeout": "120s",
			"writeTimeout": "130s",
			"idleTimeout": "140s"
		}
	}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, 110*time.Second, setting.HttpServer.ReadTimeout)
	assert.Equal(t, 120*time.Second, setting.HttpServer.ReadHeaderTimeout)
	assert.Equal(t, 130*time.Second, setting.HttpServer.WriteTimeout)
	assert.Equal(t, 140*time.Second, setting.HttpServer.IdleTimeout)
}

func TestNewSetting_NoConfigFile(t *testing.T) {
	viper.Reset()
	// Use a directory with no config file
	viper.AddConfigPath(t.TempDir())

	_, err := NewSetting()
	assert.Error(t, err)
}

func TestValidateAuthConfig(t *testing.T) {
	t.Run("valid modes accepted", func(t *testing.T) {
		for _, mode := range []string{"public", "steam", "steamAllowlist"} {
			err := validateAuthConfig(Auth{Mode: mode})
			assert.NoError(t, err, "mode %q should be valid", mode)
		}
		err := validateAuthConfig(Auth{Mode: "password", Password: "secret"})
		assert.NoError(t, err)
	})

	t.Run("invalid mode returns error", func(t *testing.T) {
		err := validateAuthConfig(Auth{Mode: "bogus"})
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "bogus")
		assert.Contains(t, err.Error(), "not valid")
	})

	t.Run("password mode without password", func(t *testing.T) {
		err := validateAuthConfig(Auth{Mode: "password"})
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "auth.password")
	})

	t.Run("removed modes are rejected", func(t *testing.T) {
		err := validateAuthConfig(Auth{Mode: "steamGroup"})
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "not valid")

		err = validateAuthConfig(Auth{Mode: "squadXml"})
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "not valid")
	})
}

func TestNewSetting_AuthModeDefault(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	err := os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{"secret": "test-secret-value"}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, "public", setting.Auth.Mode)
}

func TestNewSetting_AuthModeInvalid(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	err := os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{
		"secret": "test-secret-value",
		"auth": {"mode": "invalid"}
	}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	_, err = NewSetting()
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "invalid")
}

func TestNewSetting_AuthPasswordMode(t *testing.T) {
	defer viper.Reset()

	dir := t.TempDir()
	err := os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{
		"secret": "test-secret-value",
		"auth": {"mode": "password", "password": "hunter2"}
	}`), 0644)
	require.NoError(t, err)

	viper.Reset()
	viper.AddConfigPath(dir)
	setting, err := NewSetting()
	require.NoError(t, err)

	assert.Equal(t, "password", setting.Auth.Mode)
	assert.Equal(t, "hunter2", setting.Auth.Password)
}

// The session secret signs login tokens, so it cannot be the secret that
// recording producers hold.
func TestNewSetting_SessionSecret(t *testing.T) {
	defer viper.Reset()
	for _, tc := range []struct{ session, wantErr string }{
		{"synthetic-session-secret", ""},
		{"", ""},
		{"test-secret-value", "auth.sessionSecret must differ from secret"},
	} {
		dir := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{
			"secret": "test-secret-value",
			"data": "`+filepath.ToSlash(filepath.Join(dir, "data"))+`",
			"maps": "`+filepath.ToSlash(filepath.Join(dir, "maps"))+`",
			"auth": {"sessionSecret": "`+tc.session+`"}
		}`), 0o644))
		viper.Reset()
		viper.AddConfigPath(dir)
		setting, err := NewSetting()
		if tc.wantErr != "" {
			assert.ErrorContains(t, err, tc.wantErr)
			continue
		}
		require.NoError(t, err)
		assert.Equal(t, tc.session, setting.Auth.SessionSecret)
	}
}

func TestNewSetting_LoggingAndProxies(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "setting.json"), []byte(`{"secret": "base-secret"}`), 0644))
	load := func(t *testing.T) (Setting, error) {
		t.Helper()
		viper.Reset()
		t.Cleanup(viper.Reset)
		viper.AddConfigPath(dir)
		return NewSetting()
	}

	t.Run("defaults trust no proxy", func(t *testing.T) {
		setting, err := load(t)
		require.NoError(t, err)
		assert.Equal(t, "info", setting.LogLevel)
		assert.Empty(t, setting.TrustedProxies)
		assert.Equal(t, []string{"X-Forwarded-For", "X-Real-IP"}, setting.RemoteIPHeaders)
	})

	t.Run("env vars", func(t *testing.T) {
		t.Setenv("OCAP_LOGLEVEL", "debug")
		t.Setenv("OCAP_TRUSTEDPROXIES", "172.18.0.0/16,10.0.0.5")
		t.Setenv("OCAP_REMOTEIPHEADERS", "CF-Connecting-IP")
		setting, err := load(t)
		require.NoError(t, err)
		level, err := setting.SlogLevel()
		require.NoError(t, err)
		assert.Equal(t, slog.LevelDebug, level)
		assert.Equal(t, []string{"172.18.0.0/16", "10.0.0.5"}, setting.TrustedProxies)
		assert.Equal(t, []string{"CF-Connecting-IP"}, setting.RemoteIPHeaders)
	})

	t.Run("invalid log level", func(t *testing.T) {
		t.Setenv("OCAP_LOGLEVEL", "verbose")
		_, err := load(t)
		assert.ErrorContains(t, err, "logLevel")
	})

	t.Run("invalid trusted proxy", func(t *testing.T) {
		t.Setenv("OCAP_TRUSTEDPROXIES", "proxy.local")
		_, err := load(t)
		assert.ErrorContains(t, err, "trusted proxy")
	})
}
