# SmartTech PM — MCP Tools Reference (`48 Tools`)

## Phase 1 — Read-Only Tools (`scope: pm.read`, `readOnlyHint: true`)
| Tool | Description |
|---|---|
| `get_overview` | Dashboard statistics (projects, tasks, overdue count, pending requests, unread notifications) + overdue task list (`Asia/Yerevan`). |
| `list_projects` | Filter/search authorized projects (`status`, `priority`, `managerId`, HY/RU/EN `search`, cursor pagination `limit <= 100`). |
| `get_project` | Authorized project details, calculated progress, manager, members, and tasks. |
| `list_tasks` | Filter/search authorized tasks (`projectId`, `assigneeId`, `managerId`, `status`, `priority`, `overdueOnly`, `dueFrom`, `dueTo`, `search`). |
| `get_task` | Task details, assignees, checklist summary, and comments (with `createdSource`). |
| `list_requests` | Material and business approval requests (`workflow_type=request`, filterable by `approvalStage`, `projectId`, `managerId`, `overdueOnly`). |
| `list_users` | Authorized work directory (excludes addresses, phone numbers, emergency contacts, and credentials). |
| `list_time_entries` | Employee and project time logs (`work_logs`) filtered by project, task, user, and date range. |
| `list_notifications` | Connected user's own notifications (`unreadOnly`, cursor pagination). |

## Phase 2 — Write Tools (`scope: pm.write`, `readOnlyHint: false`)
| Tool | Description |
|---|---|
| `create_task` | Create task in authorized project (`title <= 200`, `description <= 5000`, `idempotencyKey`, `createdSource: claude/mcp`). |
| `update_task` | Update authorized task with optional `expectedUpdatedAt` optimistic concurrency check and `idempotencyKey`. |
| `add_task_comment` | Add comment (`<= 5000` chars) to an authorized task with `createdSource` attribution. |
| `create_request` | Create business/material approval request (`workflow_type=request`, `approval_stage=pending_manager`). |
| `update_request` | Update authorized business/material request preserving approval workflow and concurrency checks. |
| `update_project` | Update authorized project fields (`name`, `description`, `status`, `priority`, `deadline`) with `expectedUpdatedAt` check. |

## Phase 3 — Nextcloud & Files Tools (`scope: chat.read` / `pm.read`)
| Tool | Scope | Description |
|---|---|---|
| `list_chats` | `chat.read` | List connected employee's Nextcloud Talk rooms via centralized rate-limit-aware scheduler. |
| `get_chat_messages` | `chat.read` | Read recent messages from an authorized Nextcloud Talk room (marked as untrusted user data). |
| `search_files` | `pm.read` | Search authorized SmartTech PM project files and optionally the connected employee's own Nextcloud Files. |


## Phase 4 — Task Checklists & Recurring Tasks (`v2.1.1`)
| Tool | Scope | Description |
|---|---|---|
| `list_task_checklist` | `pm.read` | List all checklist items (IDs, titles, `done`, positions, `checkedBy`/`checkedAt`) for an authorized task. |
| `add_task_checklist_item` | `pm.write` | Add one (`title`) or batch (`titles[]`) checklist items to an authorized task (max 100 items/task). |
| `update_task_checklist_item` | `pm.write` | Rename `title`, toggle `done: true/false`, or reorder `position` of a checklist item. |
| `delete_task_checklist_item` | `pm.write` | Remove a checklist item from an authorized task and resync task counters. |
| `list_recurring_tasks` | `pm.read` | List recurring task schedules (`daily`, `weekly`, `monthly`, `yearly`) accessible to the user. |
| `create_recurring_task` | `pm.write` | Create a recurring task schedule (with optional checklist template & `createFirstNow`). |
| `update_recurring_task` | `pm.write` | Edit schedule, checklist template, assignee, or pause/resume (`active: true/false`). |
| `delete_recurring_task` | `pm.write` | Delete a recurring schedule (previously generated tasks are preserved). |
| `run_recurring_task_now` | `pm.write` | Manually spawn the next occurrence (atomic deduplication prevents duplicates) and advance `nextRunDate`. |
