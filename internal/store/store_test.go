package store

import (
	"testing"
	"time"

	"github.com/KEMPER0530/agent-monitor/internal/model"
)

// JSONL追記後にスナップショット集計へ反映されることを確認します。
func TestJSONLStoreAppendAndSnapshot(t *testing.T) {
	s := NewJSONLStore(t.TempDir())

	event := model.NewEvent(model.EventTask, model.StatusRunning, "Implement dashboard")
	event.CostUSD = 0.25
	event.Tokens = 1200
	event.ToolCalls = 3
	event.ToolDetails = []string{"rg", "go test"}

	if err := s.Append(event); err != nil {
		t.Fatal(err)
	}

	snapshot, err := s.Snapshot()
	if err != nil {
		t.Fatal(err)
	}

	if snapshot.Summary.TotalEvents != 1 {
		t.Fatalf("total events = %d, want 1", snapshot.Summary.TotalEvents)
	}
	if snapshot.Summary.RunningTasks != 1 {
		t.Fatalf("running tasks = %d, want 1", snapshot.Summary.RunningTasks)
	}
	if snapshot.Summary.TotalTokens != 1200 {
		t.Fatalf("tokens = %d, want 1200", snapshot.Summary.TotalTokens)
	}
	if len(snapshot.Events[0].ToolDetails) != 2 {
		t.Fatalf("tool details = %#v", snapshot.Events[0].ToolDetails)
	}
}

// 同じtaskIdの完了イベントが届いたら、実行中として残さないことを確認します。
func TestBuildSnapshotCountsLatestTaskState(t *testing.T) {
	running := model.NewEvent(model.EventTask, model.StatusRunning, "Start deploy")
	running.TaskID = "deploy-1"
	success := model.NewEvent(model.EventTask, model.StatusSuccess, "Finish deploy")
	success.TaskID = "deploy-1"

	snapshot := BuildSnapshot([]model.Event{running, success})

	if snapshot.Summary.RunningTasks != 0 {
		t.Fatalf("running tasks = %d, want 0", snapshot.Summary.RunningTasks)
	}
}

// 同じtaskIdの質問が成功済みなら、未対応質問として残さないことを確認します。
func TestBuildSnapshotCountsLatestQuestionState(t *testing.T) {
	question := model.NewEvent(model.EventQuestion, model.StatusRunning, "Need review")
	question.TaskID = "review-1"
	answered := model.NewEvent(model.EventQuestion, model.StatusSuccess, "Review answered")
	answered.TaskID = "review-1"

	snapshot := BuildSnapshot([]model.Event{question, answered})

	if snapshot.Summary.OpenQuestions != 0 {
		t.Fatalf("open questions = %d, want 0", snapshot.Summary.OpenQuestions)
	}
}

// 必須項目がないイベントは保存せず、壊れた監視データを混入させません。
func TestJSONLStoreRejectsInvalidEvent(t *testing.T) {
	s := NewJSONLStore(t.TempDir())

	if err := s.Append(model.Event{}); err == nil {
		t.Fatal("expected validation error")
	}
}

// 実行中のまま更新が途絶えたタスクは、保存データを変えずにタイムアウト扱いで集計します。
func TestBuildSnapshotAtTimesOutStaleRunningTasks(t *testing.T) {
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	stale := model.NewEvent(model.EventTask, model.StatusRunning, "Stale task")
	stale.TaskID = "stale-1"
	stale.CreatedAt = now.Add(-3 * time.Hour)
	// taskIdなしの古い実行中イベントも対象にします。
	orphan := model.NewEvent(model.EventTask, model.StatusRunning, "No task id")
	orphan.ID = "orphan"
	orphan.CreatedAt = now.Add(-3 * time.Hour)
	// 開始は古くても、同じtaskIdのtoolイベントで更新が続いていれば実行中のままです。
	active := model.NewEvent(model.EventTask, model.StatusRunning, "Long build")
	active.TaskID = "active-1"
	active.CreatedAt = now.Add(-3 * time.Hour)
	progress := model.NewEvent(model.EventTool, model.StatusInfo, "go test")
	progress.TaskID = "active-1"
	progress.CreatedAt = now.Add(-10 * time.Minute)
	// 完了済みタスクはタイムアウト扱いにしません。
	done := model.NewEvent(model.EventTask, model.StatusRunning, "Done task")
	done.TaskID = "done-1"
	done.CreatedAt = now.Add(-5 * time.Hour)
	finished := model.NewEvent(model.EventTask, model.StatusSuccess, "Done task")
	finished.TaskID = "done-1"
	finished.CreatedAt = now.Add(-4 * time.Hour)

	events := []model.Event{done, stale, orphan, active, finished, progress}
	snapshot := BuildSnapshotAt(events, now, 2*time.Hour)

	if snapshot.Summary.RunningTasks != 1 {
		t.Fatalf("running tasks = %d, want 1", snapshot.Summary.RunningTasks)
	}
	if snapshot.Summary.TimedOutTasks != 2 {
		t.Fatalf("timed out tasks = %d, want 2", snapshot.Summary.TimedOutTasks)
	}
	if snapshot.Summary.RunningTimeoutMinutes != 120 {
		t.Fatalf("timeout minutes = %d, want 120", snapshot.Summary.RunningTimeoutMinutes)
	}
	want := map[string]bool{"Stale task": true, "No task id": true}
	for _, event := range snapshot.Events {
		if event.TimedOut != want[event.Title] {
			t.Fatalf("%s timedOut = %v", event.Title, event.TimedOut)
		}
	}
	for _, event := range events {
		if event.TimedOut {
			t.Fatal("input events must not be modified")
		}
	}
}

// タイムアウト0は無効化を意味し、古い実行中タスクもそのまま実行中です。
func TestBuildSnapshotAtTimeoutDisabled(t *testing.T) {
	now := time.Now().UTC()
	stale := model.NewEvent(model.EventTask, model.StatusRunning, "Stale task")
	stale.CreatedAt = now.Add(-48 * time.Hour)

	snapshot := BuildSnapshotAt([]model.Event{stale}, now, 0)

	if snapshot.Summary.RunningTasks != 1 || snapshot.Summary.TimedOutTasks != 0 || snapshot.Events[0].TimedOut {
		t.Fatalf("summary = %#v", snapshot.Summary)
	}
}

// ストアに設定したタイムアウトがスナップショットへ反映され、モデル名も保持されます。
func TestJSONLStoreRunningTimeoutAndModel(t *testing.T) {
	s := NewJSONLStore(t.TempDir())
	s.SetRunningTimeout(30 * time.Minute)
	event := model.NewEvent(model.EventTask, model.StatusRunning, "Old task")
	event.Model = "gpt-5-codex"
	event.CreatedAt = time.Now().UTC().Add(-time.Hour)
	if err := s.Append(event); err != nil {
		t.Fatal(err)
	}

	snapshot, err := s.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Summary.TimedOutTasks != 1 || snapshot.Summary.RunningTasks != 0 {
		t.Fatalf("summary = %#v", snapshot.Summary)
	}
	if snapshot.Events[0].Model != "gpt-5-codex" {
		t.Fatalf("model = %q", snapshot.Events[0].Model)
	}
}
