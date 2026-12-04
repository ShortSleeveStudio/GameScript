# GameScript V3 Architecture

## Overview

GameScript is a cross-platform, IDE-centric dialogue authoring and runtime system:

1. **Authoring Layer**: Web-based visual graph editor embedded in IDEs (VS Code, Rider, Visual Studio). The IDE acts as the authoritative backend.
2. **Source of Truth**: Shared SQL database (PostgreSQL/SQLite) storing dialogue, nodes, actors, localizations.
3. **Runtime Layer**: Lightweight C#/C++ packages for Unity, Unreal, Godot consuming binary snapshots.

---

## Part 1: Architecture

### 1. The V2 Pivot: Native Code First

**V1 Problem**: Code was authored in Monaco (Electron), transpiled to C#. No IDE support for autocomplete, debugging, or refactoring.

**V2 Solution**:
- Conditions/actions written in native language (C#, C++, GDScript) in the developer's IDE
- Methods marked with attributes: `[NodeCondition(nodeId)]`, `[NodeAction(nodeId)]`
- Runtime reflection builds jump tables for O(1) function dispatch
- Graph editor shows read-only code previews

**What lives where**:

| Database | Code Files (Git) |
|----------|------------------|
| Graph structure (conversations, nodes, edges) | Action implementations |
| Localizations (key, locale, text) | Condition implementations |
| Boolean flags (`has_condition`, `has_action`) | Game-specific integrations |
| Actor definitions | |
| Node metadata (positions, UI hints) | |

**Code structure**:
```csharp
// Assets/Scripts/Dialogue/conv_123.cs
public static class Conversation_123
{
    [NodeCondition(456)]
    public static bool Node_456_Condition(IDialogueContext ctx)
        => GameState.PlayerGold >= 10;

    [NodeAction(456)]
    public static async Awaitable Node_456_Action(IDialogueContext ctx)
    {
        GameState.PlayerGold -= 10;
        await AnimationManager.Play("hand_over_gold");
        // ctx provides node data (actor, text, properties) if needed
    }
}
```

`IDialogueContext` provides read-only access to node data (actor, text, properties, flags). Game-specific logic (inventory, animations) lives in your own systems.

### 2. IDE Integration

**Workflow**:
1. Enable condition/action → IDE generates method stub, opens file
2. Write implementation with full IDE support
3. Inspector shows read-only preview (fetched via symbol provider)
4. Click to jump to method in IDE
5. Disable → confirmation with diff preview → method deleted

**File watcher**: Extension watches `conv_*.cs` and updates previews on change.

### 3. Function Binding (Jump Tables)

At runtime startup, the engine builds jump tables via reflection:

1. Load snapshot, find max `node.Id` across all nodes
2. Allocate arrays sized `maxNodeId + 1`: `Func<IDialogueContext, bool>[]` for conditions, `Func<IDialogueContext, Awaitable>[]` for actions
3. Scan assemblies for methods with `[NodeCondition(nodeId, conversationId)]`, `[NodeAction(nodeId, conversationId)]` attributes
4. Place function pointers at their `nodeId` index

**Dispatch**: `conditions[node.Id](ctx)` / `actions[node.Id](ctx)`. O(1), cache-friendly.

**Build-time validation**: Same jump table generation runs at build. If a node has `has_condition=true` or `has_action=true` but no corresponding method exists, fail the build.

### 4. Binary Snapshot System

**Format: FlatBuffers (.gsb)**
- Zero-copy: engines map snapshot into memory without parsing
- Minimal heap: data accessed directly from buffer
- Random access: O(1) lookups for nodes/conversations

**Distribution: Loose-File Bundle**
```
/GameScript/
  manifest.json          # Version, locales (id + code), primaryLocale, hashes
  /locales/*.gsb         # Per-locale snapshots (dialogue, actors, localizations)
```

**Update Strategy: Reactive Full Export**
- Trigger: IDE Focus Loss (Alt-Tab) or manual "Export Now" button
- Configuration: Settings panel in Inspector (snapshot output path, auto-export toggle)
- Smart writing: Hash comparison, only write if changed (clean Git history)
- Atomic swaps: Write to temp file, then rename

**Memory**: Load entire locale snapshot at startup/locale-swap. "Loading" = reading file into byte array.

### 5. UI Architecture

**Single Webview with Golden Layout** (same as V1):
- Avoids multiple heap complexity
- IDE plugins replace Electron OS access

| Panel | Purpose |
|-------|---------|
| Graph Editor | Visual node/edge editing (Svelte Flow) |
| Inspector | Properties of selected items + project settings |
| Conversation Finder | List/search conversations |
| Localization Editor | Edit localized strings |
| Actor Manager | Manage characters |
| Locale Manager | Manage languages |
| Search | Global content search |

**Inspector Panel Layout**:
- Top bar: Connection button (left) + Settings button (right)
- Connection accordion: Database type tabs, connection form
- Settings accordion: Snapshot output path, auto-export toggle, code workspace path, Export Now button
- Inspector content: Properties of selected graph items

**Supported IDEs**:
- VS Code (primary): `vscode.window.createWebviewPanel()`
- Rider: JCEF browser panel
- Visual Studio (future): WebView2 tool window

### 6. Reactivity System

**Two-layer architecture**:

**Layer 1: In-Memory (DbRowView Stores)**
- Global map: rowId → DbRowView (one per row across entire app)
- Components subscribe via `$rowView` → automatic re-render
- CRUD → `DbRowView.onRowUpdated()` → all subscribers update

**Layer 2: Database Notifications**

| SQLite (single-user) | PostgreSQL (multiplayer) |
|---------------------|-------------------------|
| RETURNING sends rows via `db:changed` | NOTIFY with batched IDs (<8KB) |
| Immediate local update | All clients LISTEN, fetch independently |

**Key classes**:
- `DbRowView<T>` - Svelte Readable wrapping single row
- `DbTableView<T>` - Svelte Readable wrapping filtered/sorted rows
- `DbRowViewContainer<T>` - Manages ownership for row view sets
- `RowViewCache` - Singleton ensuring one DbRowView per row

### 7. Undo/Redo

Command pattern with multiplayer resilience:
- `Undoable` captures undo/redo functions + description
- `UndoManager` maintains stacks (max 100)
- On failure: remove from stack, notify user
- Reactive state: `canUndo`, `canRedo`, `nextUndoDescription`, `isBusy`

### 8. Notifications

Route through native IDE APIs:
- **Errors/Warnings**: `vscode.window.showErrorMessage/showWarningMessage`
- **Info/Success**: `vscode.window.setStatusBarMessage`

### 9. Localizations

- Export as CSV
- (future) Cloud spreadsheet sync
- (future) Engine plugin port for localization updates

### 10. Text Resolution Pipeline (V3)

V3 introduces a complete text resolution system that runs identically in all three runtimes. The FlatBuffers snapshot schema (file identifier GSP3) adds the following:

**Schema Changes (Localization)**:
- `variants: [TextVariant]` — replaces the single `text` field. Each variant has a `plural` (PluralCategory) and `gender` (GenderCategory) pair plus the text string.
- `subject_actor_idx: int` — index into the Actors array; the actor's grammatical gender drives variant selection.
- `subject_gender: GenderCategory` — direct gender override (mutually exclusive with subject actor).
- `is_templated: bool` — whether the text contains `{placeholder}` syntax requiring substitution.

**Schema Changes (Node)**:
- `voice_text_idx: int` — index into Localizations for the node's voice text (replaces inline text).
- `ui_response_text_idx: int` — index into Localizations for the node's choice button text.

**Schema Changes (Actor)**:
- `grammatical_gender: GrammaticalGender` — Masculine, Feminine, Neuter, Other, or Dynamic.
- `localized_name_idx: int` — index into Localizations for the actor's display name.

**Pipeline Steps**:
1. **Params Callback** — Runner calls `OnSpeechParams` / `OnDecisionParams` on the listener, receiving `TextResolutionParams` (optional gender override, optional `PluralArg` with decimal precision, typed `Args`).
2. **Gender Resolution** — Resolves gender from: explicit override > subject actor's grammatical gender > localization's subject_gender > `GenderCategory.Other`.
3. **Plural Resolution** — If a `PluralArg` is provided, CLDR rules (cardinal or ordinal) compute the plural category using full decimal operands (i, v, w, f, t). Otherwise defaults to `PluralCategory.Other`.
4. **Variant Selection** — `VariantResolver` picks the best text variant via three-pass fallback: exact (plural+gender), gender fallback to Other, catch-all (Other/Other).
5. **Template Substitution** — If `is_templated`, replaces `{name}` placeholders with locale-aware formatted values. Arg types: String, Int, Decimal, Percent, Currency (ISO 4217), RawInt.

**Result**: `OnSpeech` receives fully resolved `voiceText`; `OnDecision` receives `ChoiceRef` / choice dicts carrying pre-resolved `ui_response_text`. Conditions and actions access resolved text via `IDialogueContext.VoiceText` / `UIResponseText`.


### 11. Data Rules

Every write goes through the crud layer (`ui/src/lib/crud/`); components, grids and stores never write data directly. The rules themselves are pure functions in `shared/src/rules/` that throw `DataRuleError`; `crud-rules.ts` loads the current rows and runs them for creates, updates, deletes and undo/redo restores. So the editor and automation (the MCP server) can never put a project into an invalid state.

- Updates go through `updateRowsTracked`: only changed columns are written, rules are checked, and undo/redo reverts only those columns.
- Deletes that cannot be undone (actors, tag categories/values, properties, predefined values, permanent conversation delete, localization import) require `{ confirmed: true }` and have `get...Impact` functions for confirmation prompts.
- Tests: `ui/src/test/` runs the crud layer against a real SQLite database.

### 12. MCP Server (Claude)

Both IDE plugins run a local MCP server (Streamable HTTP, stateless, JSON responses) that relays tool calls to the GameScript webview, which runs them through the crud layer. Tool calls therefore follow the data rules, update the open panels live and are undoable.

```
Claude Code ──HTTP──▶ IDE plugin MCP server ──mcp:call──▶ webview (ui/src/lib/mcp) ──▶ crud ──▶ database
                     (127.0.0.1, token)      ◀─mcp:result─
```

- **Tool definitions**: `shared/src/mcp/tools.ts` (listed without the panel open). Implementations: `ui/src/lib/mcp/tools/`; they call crud functions only.
- **VS Code**: `plugins/vscode/src/mcp/` (MCP TypeScript SDK). **Rider**: `plugins/rider/.../mcp/` (Kotlin, same protocol and checks).
- **Security**: loopback only, bearer token, requests with an `Origin` header or an unexpected `Host` are refused.
- **Per project**: port derived from the workspace/project path (setting overrides it), token per project; the webview's saved connection is also kept per project.
- Calls run one at a time in the webview; the first call opens the editor if needed.

### Reactivity Guidelines

**Reactivity follows meaning, not structure.** Ask: "What meaningful change requires this work?"

**Layers**:
1. **Row**: `rowView.data` / `rowView.id` → fine-grained
2. **Table**: `tableView.rows` → structural (added/removed/reordered)
3. **Domain**: Only relevant fields trigger work

**Pattern**:
```typescript
// Define semantic signals for meaningful changes
const nodeIds = $derived(() => tableView.rows.map(r => r.id).join(','));
const nodeGeometryKey = $derived(() =>
  tableView.rows.map(r => `${r.data.id}:${r.data.x}:${r.data.y}:${r.data.width}:${r.data.height}`).join('|')
);
const edgeTopologyKey = $derived(() =>
  tableView.rows.map(r => `${r.data.id}:${r.data.sourceId}:${r.data.targetId}:${r.data.type}`).join('|')
);

// Effects depend only on signals
function effectOn(signal: unknown, fn: () => void) {
    $effect(() => { signal; untrack(fn); });
}
effectOn(nodeIds, () => reconcileNodeMembership());
effectOn(nodeGeometryKey, () => reconcileNodeGeometry());
effectOn(edgeTopologyKey, () => reconcileEdgeTopology());

// Use snapshots inside effects
const snapshot = tableView.getRowsById(activeNodeIds);
```

**Benefits**: Explicit, minimal, composable, debuggable, performant.

---

## Developer Workflow Summary

1. **Write**: Native functions in IDE + design flow in GameScript Graph
2. **Sync**: On Save → update SQL → export .gsb
3. **Play**: Engine detects update, hot-reloads snapshot. Runtime uses jump table (nodeIndex → delegate) for dispatch
4. **Edit**: In-engine localization edits refocus IDE to specific node/line
