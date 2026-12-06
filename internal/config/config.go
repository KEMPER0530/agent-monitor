package config

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	EnabledEnv     = "AGENT_MONITOR_ENABLED"
	DefaultDataDir = ".agent-monitor-data"
	MarkerFile     = ".agent-monitor"

	RunningTimeoutEnv = "AGENT_MONITOR_RUNNING_TIMEOUT_MINUTES"
	// DefaultRunningTimeout は長めのビルドやテストを誤判定しにくく、放置された実行中表示は半日以内に消える値です。
	DefaultRunningTimeout = 120 * time.Minute
)

// Config はローカル実行時に必要な設定をまとめた値です。
type Config struct {
	Enabled bool
	DataDir string
	RootDir string
	Addr    string
	// RunningTimeout を過ぎても更新がない実行中タスクは、表示上タイムアウト（強制終了）扱いにします。0で無効です。
	RunningTimeout time.Duration
}

// Load は環境変数とカレントプロジェクトから実行設定を作ります。
func Load(rootDir string) Config {
	if rootDir == "" {
		rootDir, _ = os.Getwd()
	}
	return Config{
		Enabled: IsEnabled(rootDir),
		DataDir: envOrDefault("AGENT_MONITOR_DATA_DIR", filepath.Join(rootDir, DefaultDataDir)),
		RootDir: rootDir,
		Addr:    envOrDefault("AGENT_MONITOR_ADDR", "127.0.0.1:8080"),

		RunningTimeout: RunningTimeout(),
	}
}

// RunningTimeout は分単位の環境変数を読みます。0は無効、不正値や負数は既定値に戻します。
func RunningTimeout() time.Duration {
	value := strings.TrimSpace(os.Getenv(RunningTimeoutEnv))
	if value == "" {
		return DefaultRunningTimeout
	}
	minutes, err := strconv.Atoi(value)
	if err != nil || minutes < 0 {
		return DefaultRunningTimeout
	}
	return time.Duration(minutes) * time.Minute
}

// IsEnabled は「環境変数を最優先、次に.marker、最後はOFF」の優先順位を実装します。
func IsEnabled(rootDir string) bool {
	value, ok := os.LookupEnv(EnabledEnv)
	if ok {
		return strings.EqualFold(strings.TrimSpace(value), "true")
	}

	if rootDir == "" {
		rootDir, _ = os.Getwd()
	}
	_, err := os.Stat(filepath.Join(rootDir, MarkerFile))
	return err == nil
}

// envOrDefault は空文字を未設定扱いにして、運用時の指定漏れを避けます。
func envOrDefault(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}
