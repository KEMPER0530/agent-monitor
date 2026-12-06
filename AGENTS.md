# agent-monitor 運用ルール

このリポジトリでCodexが作業する場合、手動ではなくCodex自身が `agent-monitor` へ進捗イベントを送信します。

## 自動送信タイミング

1. ユーザーから新しい依頼を受けた直後に、`status=running` の `task` イベントを送信します。
2. テスト、ビルド、デプロイ、調査で失敗した場合は、原因が分かった時点で `status=failed` または `status=blocked` のイベントを送信します。
3. 最終回答を返す直前に、結果に応じて `status=success`、`status=failed`、`status=blocked` のいずれかを必ず送信します。
4. ユーザーに手動で `curl` やCLI実行を依頼せず、Codexが実行します。

## Codex用ローカル設定

このプロジェクトではCodex監視を前提にします。

```bash
export AGENT_MONITOR_ENABLED=true
export AGENT_MONITOR_AGENT=codex
export AGENT_MONITOR_API_URL=<監視APIのURL>
export AGENT_MONITOR_API_KEY=<エージェント登録用API Key>
# 任意。未設定なら ~/.codex/config.toml（Claudeは ~/.claude/settings.json）の model を自動で使います
export AGENT_MONITOR_MODEL=<利用モデル名>
```

`.agent-monitor.env` が存在する場合、`cmd/agent-monitor` は起動時に自動で読み込みます。`.agent-monitor` が存在する場合も監視は有効です。

## AWS APIへ送信する設定

AWS APIへ送る場合は、CognitoログインではなくAPI Gateway API Keyを使います。

```bash
export AGENT_MONITOR_API_URL=<監視APIのURL>
export AGENT_MONITOR_API_KEY=<エージェント登録用API Key>
```

`AGENT_MONITOR_API_URL` が未設定の場合、または `AGENT_MONITOR_API_KEY` が未設定の場合は、ローカルの `.agent-monitor-data/events.jsonl` に保存します。

## 実行コマンド

- `--model auto` を既定で必ず付けます。`auto` は `AGENT_MONITOR_MODEL`、次に Codex の `~/.codex/config.toml`（`CODEX_HOME` 優先）または Claude Code の `~/.claude/settings.json` の `model` から利用モデルを自動取得します。
- 設定と異なるモデルで作業している場合（`/model` で切り替えた等）だけ、`--model "<実際のモデル名>"` に置き換えます。
- `--task-id` には、1つの依頼で開始から終了まで同じ値を使います（例: `codex-YYYYMMDD-HHMMSS`）。同じ値の完了イベントで実行中が解除されます。
- 開始後に一定時間（既定120分）更新がない実行中タスクは、ダッシュボード上でタイムアウト（強制終了）扱いになります。長時間作業では途中経過を同じ `--task-id` で送信します。

開始時:

```bash
AGENT_MONITOR_ENABLED=true AGENT_MONITOR_AGENT=codex go run ./cmd/agent-monitor --type task --status running --title "<作業名>" --agent codex --model auto --task-id "<作業ID>" --message "<短い状況>" --tools "<使用ツール名をカンマ区切り>"
```

終了直前:

```bash
AGENT_MONITOR_ENABLED=true AGENT_MONITOR_AGENT=codex go run ./cmd/agent-monitor --type task --status success --title "<作業名>" --agent codex --model auto --task-id "<作業ID>" --message "<完了内容>" --tools "<使用ツール名をカンマ区切り>"
```

失敗時:

```bash
AGENT_MONITOR_ENABLED=true AGENT_MONITOR_AGENT=codex go run ./cmd/agent-monitor --type error --status failed --title "<作業名>" --agent codex --model auto --task-id "<作業ID>" --message "<原因と対応>" --tools "<使用ツール名をカンマ区切り>"
```

## 失敗時の扱い

監視イベント送信に失敗しても、ユーザー依頼そのものの作業は止めません。ただし、最終回答で監視送信に失敗したことと原因を短く伝えます。
