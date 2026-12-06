import json
import ipaddress
import hmac
import os
import re
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Key


ENDPOINT_URL = os.environ.get("LOCALSTACK_ENDPOINT") or None
DEFAULT_AGENT = os.environ.get("DEFAULT_AGENT", "codex")
# 実行中タスクを強制終了扱いにするまでの無更新時間（分）。Go版の既定値と揃えます。
DEFAULT_RUNNING_TIMEOUT_MINUTES = 120


# DynamoDBリソースはLambdaの実行環境で再利用し、コールドスタート後の接続作成を減らします。
dynamodb = boto3.resource("dynamodb", endpoint_url=ENDPOINT_URL)


# API GatewayからのHTTPメソッドに応じて登録または参照へ振り分けます。
def handler(event, context):
    method = event.get("httpMethod", "GET")
    if method == "POST":
        return create_event(event)
    if method == "GET":
        return get_snapshot(event)
    if method == "DELETE":
        return delete_event(event)
    return response(405, {"error": "method not allowed"})


# イベント登録はagentに応じてCodex用またはClaude用のテーブルへ保存します。
def create_event(event):
    try:
        payload = json.loads(event.get("body") or "{}")
    except json.JSONDecodeError as exc:
        return response(400, {"error": str(exc)})

    agent_key = resolve_agent(payload.get("agent") or query_param(event, "agent"))
    table, error = table_for_agent(agent_key)
    if error:
        return error

    now_ms = int(time.time() * 1000)
    item = {
        "pk": "EVENT",
        "sk": f"{now_ms}#{payload.get('id') or str(uuid.uuid4())}",
        "id": payload.get("id") or str(uuid.uuid4()),
        "type": payload.get("type", "task"),
        "status": payload.get("status", "info"),
        "title": payload.get("title", ""),
        "message": payload.get("message", ""),
        "agent": agent_key,
        "agentLabel": payload.get("agent", agent_key),
        "model": str(payload.get("model") or "").strip()[:200],
        "taskId": payload.get("taskId", ""),
        "sourceIp": source_ip(event),
        "costUsd": Decimal(str(payload.get("costUsd", 0))),
        "tokens": int(payload.get("tokens", 0)),
        "toolCalls": int(payload.get("toolCalls", 0)),
        "toolDetails": tool_details(payload),
        "createdAt": payload.get("createdAt") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if not item["title"]:
        return response(400, {"error": "title is required"})
    table.put_item(Item=item)
    return response(201, normalize(item))


# CloudFrontの共有値を検証してからviewer IPを採用し、直アクセスは接続情報を使います。
def source_ip(event):
    value = ((event.get("requestContext") or {}).get("identity") or {}).get("sourceIp", "")
    headers = {key.lower(): val for key, val in (event.get("headers") or {}).items()}
    expected = os.environ.get("CLOUDFRONT_ORIGIN_SECRET", "")
    provided = headers.get("x-agent-origin-secret", "")
    if expected and isinstance(provided, str) and hmac.compare_digest(expected, provided):
        value = headers.get("x-agent-source-ip", "")
    try:
        return str(ipaddress.ip_address(value))
    except (ValueError, TypeError):
        return ""


# 認証済みユーザーだけが、選択中agentの正確な保存キーを指定して1件削除できます。
def delete_event(event):
    claims = ((event.get("requestContext") or {}).get("authorizer") or {}).get("claims")
    if not claims and not ENDPOINT_URL:
        return response(403, {"error": "authentication required"})
    agent = query_param(event, "agent")
    key = query_param(event, "eventKey")
    if agent not in ("codex", "claude") or not isinstance(key, str) or not key or len(key) > 1024:
        return response(400, {"error": "agent and eventKey are required"})
    table, error = table_for_agent(agent)
    if error:
        return error
    table.delete_item(Key={"pk": "EVENT", "sk": key})
    return response(200, {"deleted": True})


# ダッシュボードが必要な集計値をagent別のDynamoDBテーブルから作ります。
def get_snapshot(event):
    agent_key = resolve_agent(query_param(event, "agent"))
    table, error = table_for_agent(agent_key)
    if error:
        return error

    result = table.query(KeyConditionExpression=Key("pk").eq("EVENT"), ScanIndexForward=True)
    events = [normalize(item) for item in result.get("Items", [])]
    latest_tasks = latest_task_events(events)
    latest_questions = latest_question_events(events)
    timeout_minutes = running_timeout_minutes()
    timed_out_keys = apply_running_timeout(events, latest_tasks, time.time(), timeout_minutes)
    summary = {
        "agent": agent_key,
        "totalEvents": len(events),
        "runningTasks": sum(
            1 for key, item in latest_tasks.items() if item["status"] == "running" and key not in timed_out_keys
        ),
        "timedOutTasks": len(timed_out_keys),
        "runningTimeoutMinutes": timeout_minutes,
        "failedEvents": sum(1 for item in events if item["status"] == "failed"),
        "openQuestions": sum(1 for item in latest_questions.values() if item["status"] != "success"),
        "totalCostUsd": sum(float(item.get("costUsd", 0)) for item in events),
        "totalTokens": sum(int(item.get("tokens", 0)) for item in events),
        "totalToolCalls": sum(int(item.get("toolCalls", 0)) for item in events),
        "lastEventMessage": events[-1]["message"] or events[-1]["title"] if events else "",
    }
    return response(
        200,
        {
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "summary": summary,
            "events": events,
        },
    )


# latest_task_events は同じtaskIdの作業を最新状態へ畳み込み、完了済みを実行中に残しません。
def latest_task_events(events):
    latest = {}
    for item in events:
        if item["type"] != "task":
            continue
        task_key = item.get("taskId")
        if not task_key and item["status"] == "running":
            task_key = item["id"]
        if task_key:
            latest[task_key] = item
    return latest


# running_timeout_minutes は環境変数の分数を読みます。0は無効、不正値や負数は既定値に戻します。
def running_timeout_minutes():
    value = (os.environ.get("RUNNING_TIMEOUT_MINUTES") or "").strip()
    if not value:
        return DEFAULT_RUNNING_TIMEOUT_MINUTES
    try:
        minutes = int(value)
    except ValueError:
        return DEFAULT_RUNNING_TIMEOUT_MINUTES
    return minutes if minutes >= 0 else DEFAULT_RUNNING_TIMEOUT_MINUTES


# apply_running_timeout は保存データを変えずに、更新が途絶えた実行中タスクへtimedOutを付けます。
# 最終更新は同じtaskIdを持つ全イベントの最新createdAtです。taskIdなしは開始イベント自身の時刻です。
def apply_running_timeout(events, latest_tasks, now_seconds, timeout_minutes):
    last_activity = {}
    for item in events:
        task_id = item.get("taskId")
        created = parse_time(item.get("createdAt"))
        if task_id and created is not None and created > last_activity.get(task_id, float("-inf")):
            last_activity[task_id] = created

    timed_out = set()
    if timeout_minutes > 0:
        for key, item in latest_tasks.items():
            if item["status"] != "running":
                continue
            last = last_activity.get(key, parse_time(item.get("createdAt")))
            # 時刻が読めないイベントは誤って終了扱いにしないよう対象外にします。
            if last is not None and now_seconds - last > timeout_minutes * 60:
                timed_out.add(key)

    for item in events:
        key = item.get("taskId") or item["id"]
        item["timedOut"] = item["type"] == "task" and item["status"] == "running" and key in timed_out
    return timed_out


# parse_time はGoのRFC3339Nano（ナノ秒）やZ表記も含めてUNIX秒へ変換します。
def parse_time(value):
    if not isinstance(value, str) or not value:
        return None
    text = value.strip().replace("Z", "+00:00")
    text = re.sub(r"(\.\d{6})\d+", r"\1", text)
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


# latest_question_events は回答済みの質問を未対応件数に残さないよう最新状態へ畳み込みます。
def latest_question_events(events):
    latest = {}
    for item in events:
        if item["type"] != "question":
            continue
        question_key = item.get("taskId")
        if not question_key and item["status"] != "success":
            question_key = item["id"]
        if question_key:
            latest[question_key] = item
    return latest


# queryStringParametersはAPI Gatewayの設定によりNoneになるため安全に取り出します。
def query_param(event, name):
    params = event.get("queryStringParameters") or {}
    return params.get(name)


# 保存先agentはcodex/claudeに正規化し、不明な値はデフォルトへ寄せます。
def resolve_agent(agent):
    value = (agent or DEFAULT_AGENT or "codex").lower()
    if "claude" in value:
        return "claude"
    if "codex" in value:
        return "codex"
    return DEFAULT_AGENT if DEFAULT_AGENT in ["codex", "claude"] else "codex"


# agentごとの有効フラグとテーブル名を確認してDynamoDB Tableを返します。
def table_for_agent(agent):
    if agent == "claude":
        if os.environ.get("CLAUDE_MONITOR_ENABLED", "true").lower() != "true":
            return None, response(403, {"error": "claude monitoring is disabled"})
        table_name = os.environ.get("CLAUDE_EVENTS_TABLE_NAME")
    else:
        if os.environ.get("CODEX_MONITOR_ENABLED", "true").lower() != "true":
            return None, response(403, {"error": "codex monitoring is disabled"})
        table_name = os.environ.get("CODEX_EVENTS_TABLE_NAME")

    if not table_name:
        return None, response(500, {"error": f"{agent} table is not configured"})
    return dynamodb.Table(table_name), None


# DecimalなどDynamoDB固有の型をJSONレスポンスで扱える値へ戻します。
def normalize(item):
    return {
        "id": item.get("id", ""),
        "eventKey": item.get("sk", ""),
        "sourceIp": item.get("sourceIp", ""),
        "type": item.get("type", ""),
        "status": item.get("status", ""),
        "title": item.get("title", ""),
        "message": item.get("message", ""),
        "agent": item.get("agent", ""),
        "agentLabel": item.get("agentLabel", item.get("agent", "")),
        "model": item.get("model", ""),
        "taskId": item.get("taskId", ""),
        "costUsd": float(item.get("costUsd", 0)),
        "tokens": int(item.get("tokens", 0)),
        "toolCalls": int(item.get("toolCalls", 0)),
        "toolDetails": normalize_tool_details(item.get("toolDetails", [])),
        "createdAt": item.get("createdAt", ""),
    }


# tool_details は複数の入力名を許容し、Lambda保存前に配列へ正規化します。
def tool_details(payload):
    return normalize_tool_details(payload.get("toolDetails") or payload.get("tools") or payload.get("toolNames") or [])


# normalize_tool_details は既存データやCSV文字列を安全な文字列配列として扱います。
def normalize_tool_details(value):
    if isinstance(value, str):
        raw_items = value.split(",")
    elif isinstance(value, list):
        raw_items = value
    else:
        raw_items = []

    details = []
    seen = set()
    for raw_item in raw_items:
        item = str(raw_item).strip()
        if not item or item in seen:
            continue
        seen.add(item)
        details.append(item)
    return details


# Lambda Proxy Integration向けのレスポンス形式へ揃えます。
def response(status_code, body):
    return {
        "statusCode": status_code,
        "headers": {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
        },
        "body": json.dumps(body),
    }
