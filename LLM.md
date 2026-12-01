# DrawflowIVR — instructions for an LLM

Use this file when writing or changing code that hosts the IVR builder. The implementation is `src/ivr.js` and `src/ivr.css`. Do not invent options, node types, message codes, or payload fields that are not listed here. If a behaviour is not in this file, read `src/ivr.js` before guessing.

`sample.html` is a local demo page. It is not part of the library and must not be committed unless the user asks.

## Mount

One editor per page. Node HTML calls back through `DrawflowIVR.h`, so a second `init` throws.

```html
<link rel="stylesheet" href="dist/drawflow.min.css">
<link rel="stylesheet" href="src/ivr.css">
<script src="dist/drawflow.min.js"></script>
<script src="node_modules/dagre/dist/dagre.min.js"></script>
<script src="src/ivr.js"></script>
```

Serve the page over HTTP. `file://` blocks the scripts.

```js
const editor = new Drawflow(document.getElementById('drawflow'));
editor.start();

const ivr = DrawflowIVR.init(editor, {
  palette: document.getElementById('palette'),
  nameInput: document.getElementById('ivrName'),
  onSave(data) { /* data is { ivr: {...} } */ }
});
```

The shell markup is a wrapper with class `ivr-ui ivr-shell`, a `header`, and a `.body` that holds `<nav class="palette" id="palette">` and `<div id="drawflow">`. The add-on adds `ivr-ui` and `drawflow-ivr` to the canvas. Put `position: relative` on the panel host if it is not already positioned. `panelHost` defaults to the canvas parent.

Load dagre before `src/ivr.js` runs any layout. `autoLayout()`, `importIvr()`, `loadSample()`, and `init({data})` call `window.dagre`. `fitView()` does not.

`src/ivr.css` defines the `--zv-*` design tokens on `:root` and the theme classes on `body`. Override those tokens to restyle. Everything else is scoped under `.ivr-ui`.

## What the host owns

The builder draws the canvas, palette, edit panel, import dialog, zoom tools, and minimap. The host owns:

- the IVR name input
- which palette items exist, and which are disabled
- lookup data (agents, queues, trunks, audio) or `dataSource` / `getAgents`
- extra validation and message text
- what happens with a valid save payload

Do not reimplement wiring rules, the save payload, or node HTML in the host.

## Public API

`DrawflowIVR.init(editor, opts)` returns this object. Call the methods on the returned value.

| Method | Behaviour |
| --- | --- |
| `importIvr(data)` | Rebuild the canvas from an ivrdata payload. Accepts `{ivr:{...}}` or the inner object. Throws `Error` when there is no `"0"` level or a key has an unknown `actionType`. Returns `false` if the user cancels the replace confirm. Runs auto-layout, then looks up missing agent and queue names. |
| `reset()` | Clear to Incoming call only. No confirm. |
| `toIvrData()` | Return the current `{ivr}` payload. Does not validate. |
| `saveIvr()` | Validate, then call `onSave(data)`. Without `onSave`, open a JSON drawer. Returns the payload, or `undefined` when a blocking error stops the save. |
| `validate()` | Run the built-in checks, then the `validate` hook. Return the first error `{code, msg, nodeId?, field?, keyIdx?, warnOnly?}`, a warning, or null. Does not highlight anything. |
| `loadSample()` | Replace the canvas with the built-in Acme sample. Confirms if the canvas is not empty. The sample is 5 levels deep. |
| `autoLayout()` | Arrange nodes with dagre, then frame the flow. |
| `fitView()` | Zoom out until the whole flow is on screen. |
| `refreshMinimap()` | Redraw the minimap and zoom label. Call after a theme class change. |
| `openImport()` | Open the JSON import dialog. |
| `closeInspector()` | Close the edit panel. |
| `getName()` / `setName(v)` | Read or set the IVR name. |
| `setLookups(o)` | Replace agents, queues, trunks, audio, or `numberCountry`. |
| `addAgents(items, type?)` | Merge `{id, name, type?}` into the agent/queue cache. |
| `setPalette(groups)` | Replace the palette. Pass nothing to restore the default. |
| `getMessages()` | Copy of the built-in message strings. |

`init` may be called once. There is no destroy.

Replace, delete-with-children, rewire, and mode-change prompts use `window.confirm`. The host cannot replace those dialogs through the API.

## init options

All keys are optional.

### palette and paletteItems

`palette` is the element to fill. `paletteItems` is an array of sections:

```js
[
  { section: 'Call Routing', color: '#00727c', items: [
    { type: 'agent', label: 'Ring one agent', title: 'Ring one agent',
      nodeTitle: 'Sales agent', icon: 'ti ti-headset', disabled: false }
  ]}
]
```

- `type` must be a palette type below. `entry`, `invalid`, `noinput`, and `handler` are rejected.
- `label` is the palette text. Default is the node title.
- `color` overrides the dot colour. A section `color` applies to its items.
- `icon` is a CSS class used instead of the dot, for example `ti ti-headset`. The page must load that icon font. Omit `icon` to keep the coloured dot. Zoom, auto-layout, and the minimap icon are built in. Do not pass those.
- `title` is the hover tooltip.
- `nodeTitle` is the name of the node when it is added. The user can still edit it. It is truncated to `limits.maxName` (default 100).
- `hidden: true` omits the item.
- `disabled: true` greys the item out. A string is the tooltip and the toast shown on click.

Default sections, if `paletteItems` is omitted: IVR Flow (dtmf), Message, Call Routing (agent, queue, extension, forward, siptrunk), If not answered (voicemail, hangup), Menu Navigation (gotoprev, gotomain, repeat).

### limits

```js
limits: { maxKeys: 12, maxLevels: 5, maxMessage: 1000, maxName: 100, phoneMin: 7, phoneMax: 15 }
```

Clamped ranges: `maxKeys` 1–12, `maxLevels` 1–50, `maxMessage` 1–100000, `maxName` 1–1000, `phoneMin` 1–30, `phoneMax` from `phoneMin` to 30. Keys are `1`–`9`, `0`, `*`, `#`.

`loadSample()` builds 5 menu levels. A `maxLevels` below 5 makes that load toast "You can't add more than {max} levels."

### messages, rules, validation

`messages` replaces built-in strings. A value is a string or `function(vars)`. `{name}` style placeholders are filled from `vars`. Only codes the builder emits are used, so an override for any other code does nothing. If a message function throws, the built-in text is shown. `getMessages()` lists every code and its default.

`rules: { code: false }` turns off an optional check. Allowed codes: `audioFileMissing`, `keyDigitMissing`, `keyMessageChars`, `keyNameChars`, `textChars`, `ivrNameRequired`, `orphanNode`, `phoneIndian`, `phoneInvalid`. Any other code logs a warning and stays on. These stay on because the saved payload would be invalid without them: `menuRequired`, `rootMenuNoKey`, `menuEmpty`, `keyNoAction`, `keyMessageRequired`, `keyNameRequired`, `agentRequired`, `queueRequired`, `trunkRequired`, `phoneDigits`, `audioRequired`, `textRequired`, the handler checks, and the wiring toasts.

`validate(ctx)` runs on Save after the built-in checks pass. `validateNode(node, ctx)` runs when an edit panel is saved. `node` is a copy of that node's data plus `{id, type}`.

Return `null`, a string, or `{ msg, nodeId?, field?, keyIdx?, warnOnly? }`. A hook result always gets `code: 'custom'`. A hook that throws is logged and treated as passing. `field` is the input `data-field`: `name`, `agentId`, `queueId`, `fwd`, `welText`, `menuFile`, and the same kind of names on other inputs. `field: 'ivrName'` marks the host name input.

`ctx` has `nodes`, `node(id)`, `nodesOfType(type)`, `parentOf(id)`, `childrenOf(id)`, `ivrName`, `limits`, `toIvrData()`. Node ids are strings. Each node is a copy, so changing it does not change the canvas.

`onValidationError(err, {source})` replaces the built-in toast. `source` is `'save'` or `'panel'`. `err` has `code` and `msg`, plus `nodeId`, `field`, or `keyIdx` when known. Return `false` to also skip the built-in highlight.

`audioFileMissing` is a warning. Save still proceeds after it.

### Lookups and paging

Static lists, each item `{id, name}`:

- `agents` — people. A combined list may include queues with `type: 'group'` or `type: 'queue'`.
- `queues` — same shape. Stored internally as `type: 'group'`.
- `trunks`, `audioLibrary`
- `numberCountry` — default `'US'`. Used by the Indian-number rule.

`dataSource` makes the add-on call the host APIs. Keys: `agents`, `queues`, `subagents`, `trunks`, `audio`. Each value:

- `URL` — string or `function(params) -> url`
- `type` — `'GET'` (default) or `'POST'`
- `queryParam(params) -> object` sent as the query string or body. `params` is `{query, pages, ids}`. `pages` starts at 1. `ids` is set only when resolving names already saved in an IVR.
- `success(response, params) -> { results: [{id, name, type?}], more }`. `more: true` requests the next page.
- `search(params) -> Promise` instead of `URL`, when the app already has its own request.
- `dataMapping: { value: 'id', text: 'name' }` when results use other field names.
- `delay` — search debounce in ms, default 250.
- `error(err, params)`

`getAgents({agentIds, queueIds})` returns or resolves to `[{id, name, type?}]` for ids in an imported IVR that are not cached yet. Used when `dataSource` is not set.

`onPanelRender(panelEl, {nodeId, nodeType, addAgents})` runs each time the edit panel is drawn. Enhance `select[data-field="agentId"|"queueId"|"hSubId"|"trunkId"|"hTrunkId"]`. The select must still fire `change`. Return a cleanup function. It runs before the next draw and on close.

`onSave(data)` receives the payload when `saveIvr()` passes validation.

`data` on `init` is an ivrdata payload loaded immediately.

## Node types

Palette types, and the `actionType` written on a menu key:

| type | Palette title | Key actionType | Notes |
| --- | --- | --- | --- |
| `dtmf` | DTMF Menu | `ivr` | A menu. Has keys. |
| `message` | Message | none | Not saved as a node. Its text becomes the next key's `welcomeMessage`. One output. |
| `agent` | Agent | `agent` | `agentId`. Has a Not answered port. |
| `queue` | Queue | `agent` | `queueId`, saved as `groupId`. Has a Not answered port. |
| `extension` | Extension | `extension` | `digits`, default 3, saved as `collectDigits`. Has a Not answered port. |
| `forward` | Forward Number | `forwardnumber` | `fwd` phone number. No Not answered port. |
| `siptrunk` | Elastic SIP Trunk | `elasticsiptrunk` | `trunkId`. Has a Not answered port. |
| `voicemail` | Voicemail | none on a key | Only after a Not answered port. Saved inside `callActionHandler`. |
| `hangup` | Hangup | `hangup` | From a key, a message, or Not answered. Optional goodbye in `msg`. |
| `gotoprev` | Go to Previous | `gotoprev` | Not on the root menu. Once per menu. |
| `gotomain` | Go to Main | `gotomain` | Not on the root menu. Once per menu. |
| `repeat` | Repeat Menu | `repeatcurrentmenu` | Allowed on the root. Once per menu. |

`importIvr` accepts exactly these key actionTypes: `ivr`, `agent`, `extension`, `forwardnumber`, `elasticsiptrunk`, `repeatcurrentmenu`, `gotoprev`, `gotomain`, `hangup`. Any other value throws.

Created by the add-on, never from the palette:

- `entry` — Incoming call. Always present. Cannot be deleted. Its output wires to the root menu, directly or through one Message.
- `invalid` / `noinput` — wrong-key and no-key cards attached to each menu. Their text is one IVR-wide setting, so editing it on any menu changes every menu. They cannot be wired or deleted.
- `handler` — internal type. Not answered targets are normal nodes.

The IVR-level Default Action Handler (`ivr.callActionHandler`) is also one IVR-wide setting.

## Wiring the model must respect

- The root is the menu Incoming call leads to. If Incoming call is unwired, the first menu with no parent is used.
- A menu key connects to an action, or to a Message and then an action.
- A Message can only come from a menu key or from Incoming call.
- Each output port leads to one node, and each node has one parent. Dropping a wire on a busy port or node asks whether to move the old wire.
- Go to Previous and Go to Main are refused on the root menu.
- Repeat, Go to Previous, and Go to Main can each appear once on a menu.
- A new DTMF menu is refused past `maxLevels`. The root is level 1. A Message between menus does not add a level.
- Not answered on agent, queue, extension, or SIP trunk connects to voicemail, hangup, agent, queue, forward, or SIP trunk.
- After a not-answered agent or queue, the next node can only be voicemail or hangup.
- An extension Not answered path can go to voicemail, hangup, forward, or SIP trunk.
- Voicemail connects from a Not answered port.
- Hangup connects from a menu key, a message, or a Not answered port.
- Do not wire a loop. Do not wire Invalid or No selection by hand.

## Save payload

`toIvrData()` / `onSave` shape:

```js
{
  ivr: {
    name: 'Acme Corp Main Line',
    welcome: { mode: 'text', message: '' },
    invalidSelection: { mode: 'text', message: '', audioLanguage: 'en-US', audioVoice: '2' },
    noSelection: { mode: 'text', message: '', audioLanguage: 'en-US', audioVoice: '2' },
    callActionHandler: { name: 'Default Action Handler', actionType: 'voicemail', message: { /* msg */ } },
    '0': { menuType: 'text', menuFile: '', menus: [ /* keys of the root menu */ ] },
    '01': { menuType: 'text', menuFile: '', menus: [ /* keys of the menu reached by key 1 */ ] }
  }
}
```

Level keys are the path of menu keys. `'0'` is the root. `'01'` is key 1 of the root. `'012'` is key 2 of that child.

A menu entry:

```js
{
  key: '1',
  name: 'Press 1 for Sales',
  actionType: 'agent',
  audioLanguage: 'en-US',   // only when the menu prompt is text
  audioVoice: '2',
  welcomeMessage: { mode: 'text', message: '', audioLanguage: 'en-US', audioVoice: '2' },
  agentId: 'ag_01',
  groupId: '',
  callActionHandler: { /* only when Not answered is wired */ }
}
```

Other action fields, only on the matching type: `collectDigits` (extension), `forwardNumber` (digits only), `sipTrunkId`. Queue sets `groupId` and leaves `agentId` empty. Audio messages are `{mode:'audio', audioId}`. Text messages are `{mode:'text', message, audioLanguage, audioVoice}`.

`welcomeMessage` is written for a nested menu (empty), agent, queue, extension, SIP trunk, and hangup. Forward, Go to Previous, Go to Main, and Repeat get one only when a Message sits in front of them. A Message in front of an action replaces that action's own welcome in the payload.

### callActionHandler

The handler uses its own action names. They are not the key actionTypes.

```js
{ name: 'Sales voicemail', actionType: 'voicemail', message: { /* msg */ } }
{ name: 'End', actionType: 'hangup', message: { /* optional goodbye */ } }
{ name: 'Overflow', actionType: 'forward', forwardNumber: '14155550123' }
{ name: 'Trunk', actionType: 'siptrunk', sipTrunkId: 'tr_01' }
{ name: 'Backup', actionType: 'subagent', agentId: 'ag_03', groupId: '',
  fallbackActionType: 'voicemail', message: { /* fallback greeting */ } }
```

`subagent` sets `agentId` for an agent or `groupId` for a queue. `fallbackActionType` is `voicemail` or `hangup`. `message` is written for voicemail, hangup, and a subagent whose fallback is voicemail.

### What does not round-trip

- The Incoming call greeting is not in the payload. `ivr.welcome` is always `{mode:'text', message:''}`.
- On import, a Message node is recreated only in front of a nested menu. In front of an action, its text becomes that node's own welcome.
- A SIP trunk Not answered target gets a Voicemail added after it on import, because the payload has no next step there.
- Node positions are not saved. Import runs auto-layout.

`importIvr` accepts this object with or without the outer `ivr` key.

## Theme

Set `document.body.className` to `''`, `'dm'`, `'bluetheme'`, or `'low-cont-dm'`, then call `ivr.refreshMinimap()`.

## Canvas and keyboard

Built in, no host code needed:

- Wheel or trackpad pinch zooms around the pointer. The zoom range is 10% to 200%.
- The left toolbar has zoom in, the zoom percentage, zoom out, and auto-layout. The minimap is at the bottom right and can be collapsed. Its open or closed state is kept in `localStorage` under `ivrMinimap`.
- Auto-layout keeps at least 65% zoom. If the flow does not fit at that zoom, it pans to Incoming call.
- Keyboard: Tab moves through nodes. Enter or Space opens a node. Shift+F10 opens its menu. Delete removes it. With the canvas focused, the arrow keys pan (Shift for larger steps) and `+` / `-` zoom. Escape closes the panel and returns focus to the node.
- Right-click a wire to remove it.

The accessibility work targets WCAG 2.2 AA. Do not remove `aria-*` attributes, roles, or `:focus-visible` rules when changing node HTML or CSS.

## Do not

- Do not add a second DrawflowIVR on the same page.
- Do not commit `sample.html` unless the user asks.
- Do not load a Tabler (or other) icon font unless the host already has one. Palette `icon` classes render blank without it.
- Do not pass icons for zoom in, zoom out, auto-layout, or the minimap.
- Do not drop `maxLevels` below the depth of a flow you then load. The sample flow needs 5.
- Do not invent payload keys. Save output is the contract.
- Do not use key actionTypes (`forwardnumber`, `elasticsiptrunk`) inside `callActionHandler`. It uses `forward`, `siptrunk`, and `subagent`.
- Do not put `message` or `voicemail` as a key `actionType` in a payload you pass to `importIvr`. It throws.
