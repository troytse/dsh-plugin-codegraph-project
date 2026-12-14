/**
 * The plugin mounted into a real Cordis runtime with the real tool registry, prompt registry,
 * and subprocess service — only the CodeGraph server itself is stubbed, so the paths under test
 * (event wiring, tool registration, per-session gating, sharing, live index detection, teardown)
 * are the production ones.
 *
 * What this file exists to prove:
 *   - a workspace with no index starts NO process and every CodeGraph call from that session is
 *     refused with an actionable reason;
 *   - an indexed workspace registers the tool for the process and lets that session call it;
 *   - two sessions in one project share ONE server process;
 *   - an index created while a session is running lifts the refusal live, with no restart;
 *   - disposing the last session unregisters the tool and reaps the process.
 */

import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import systemPromptPlugin from '@deepseek-ai/dsh-system-prompt'
import toolsPlugin from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { apply as applyPlugin, Config } from '../lib/index.js'
import { fakeSubprocess } from './fake-subprocess.js'

const STUB = new URL('./stub-mcp-server.js', import.meta.url).pathname

/** Remove the stand-in home directory when this file's tests are done. */
after(() => rmSync(FAKE_HOME, { recursive: true, force: true }))

/**
 * A stand-in home directory under which every scratch path lives.
 *
 * The plugin refuses an index AT the home directory, and it learns the home from the
 * environment, so the test controls `HOME` to exercise that boundary the same way a real
 * machine does. Setting it globally is deliberate: it keeps `protectedHomes()` consistent for
 * every test in this file instead of only the one that changes it.
 */
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'cgraph-home-'))
process.env.HOME = FAKE_HOME
process.env.USERPROFILE = FAKE_HOME

/** Create a project root, optionally already indexed. */
function makeProject(t, { indexed }) {
  const base = mkdtempSync(join(FAKE_HOME, 'cgraph-int-'))
  const root = join(base, 'project')
  mkdirSync(root, { recursive: true })
  if (indexed) {
    mkdirSync(join(root, '.codegraph'), { recursive: true })
    writeFileSync(join(root, '.codegraph', 'codegraph.db'), '')
  }
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return root
}

/**
 * Build a harness context: real Cordis, real registries, a stub-backed subprocess, and a fake
 * agent registry implementing the one method the plugin reads.
 */
async function harness(t, options = {}) {
  const ctx = new Context()
  // DSH 0.3's SystemPrompt registers its section-admission projection. The
  // integration fixture does not exercise session admission, so a minimal
  // projection handle is enough to let the real services activate.
  ctx.provide('sessionProjections', {
    register: async () => ({
      stateOf: () => ({ sections: [], complete: false, needsRebuild: false }),
    }),
  })
  ctx.plugin(systemPromptPlugin)
  ctx.plugin(toolsPlugin)
  for (let attempt = 0; attempt < 100 && ctx.get('tools') === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const tools = ctx.get('tools')
  if (tools === undefined) throw new Error('the tools service did not activate')
  tools.setRoot(new NativeToolRegistry())

  const agents = new Map()
  const spawned = []
  ctx.provide('subprocess', {
    async resolveExecutable(command) {
      if (command !== 'npx' && command !== 'npx.cmd') throw new Error(`fake: ${command} not found`)
      return process.execPath
    },
    spawn(spec) {
      spawned.push(spec)
      return fakeSubprocess.spawn(spec)
    },
  })
  ctx.provide('agents', { get: (id) => agents.get(id) })

  // The row configuration is schema-resolved by the loader in a real deployment; the test
  // applies the same schema, then substitutes only the launched program.
  applyPlugin(ctx, new Config({
    enabled: true,
    version: 'stub',
    packageSpec: 'codegraph-stub@0.0.0',
    cacheDir: join(tmpdir(), 'cgraph-int-cache'),
    serverName: 'codegraph',
    toolCallTimeoutMs: 5_000,
    pollIntervalMs: 250,
    pollMaxMs: 0,
    telemetry: false,
    cliProbe: false,
    usageGuidance: true,
    diagnosticTool: false,
    argvBuilder: () => [process.execPath, STUB],
    ...options,
  }))
  await new Promise((resolve) => setTimeout(resolve, 30))
  t.after(() => rmSync(join(tmpdir(), 'cgraph-int-cache'), { recursive: true, force: true }))
  return { ctx, agents, spawned, tools, systemPrompt: ctx.get('systemPrompt') }
}

/**
 * Create an agent the way the harness does: a scoped context, a session header carrying the
 * workspace directory, and an `agent/created` announcement dispatched through the agent's scope
 * carrier (which is what makes a scoped listener observe it).
 */
function createAgent(h, cwd, source = {}) {
  const id = source.id ?? `session-${Math.random().toString(36).slice(2, 8)}`
  const scoped = createScope(h.ctx, { id })
  const agent = { id, session: { header: { cwd } }, ctx: scoped.ctx }
  h.agents.set(id, agent)
  h.ctx.emit(scopeTarget(agent, agent), 'agent/created', { agent })
  return { agent, scope: scoped, carrier: scopeTarget(agent, agent) }
}

/** Announce an agent's disposal through its carrier. */
function disposeAgent(h, session) {
  h.agents.delete(session.agent.id)
  h.ctx.emit(session.carrier, 'agent/disposed', { agent: session.agent })
  session.scope.dispose()
}

/** Wait until a predicate holds. */
async function waitFor(predicate, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

/** Tool names registered on the root registry. */
function registeredTools(h) {
  return h.tools.getAll().map((tool) => tool.name)
}

/** Call one tool as a given session, exactly as the model dispatch does. */
async function callTool(h, agent, name, args) {
  const batch = await h.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `call-${String(agent.id)}-${name}`,
      name,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
    agent,
  })
  return batch.results[0].result
}

/** Flatten a tool result's text for assertions. */
function textOf(result) {
  return (result.content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

test('a workspace with no index starts no process and refuses CodeGraph calls', async (t) => {
  const h = await harness(t)
  const root = makeProject(t, { indexed: false })
  const session = createAgent(h, root)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(h.spawned.length, 0, 'no CodeGraph process may be started for an unindexed project')
  assert.deepEqual(registeredTools(h), [], 'and no tool may be registered before any project is live')

  // The refusal path itself is exercised once a project exists somewhere; here the session's
  // own workspace has no index, so a call must say exactly that.
  const other = makeProject(t, { indexed: true })
  const otherSession = createAgent(h, other)
  assert.ok(await waitFor(() => registeredTools(h).length === 1))
  const refused = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
  assert.equal(refused.isError, true, 'an unindexed session must not be able to call CodeGraph')
  assert.match(textOf(refused), /no CodeGraph index exists/)
  assert.match(textOf(refused), /codegraph@stub init -y/)
  disposeAgent(h, session)
  disposeAgent(h, otherSession)
})

test('an index at the home directory never becomes every session\'s project', async (t) => {
  // The bug this guards: a single `~/.codegraph/codegraph.db` made the home directory the
  // project of every session underneath it, so CodeGraph was offered for a codebase nobody
  // indexed. The walk must refuse the home root itself while still serving a real project
  // nested inside it.
  mkdirSync(join(FAKE_HOME, '.codegraph'), { recursive: true })
  writeFileSync(join(FAKE_HOME, '.codegraph', 'codegraph.db'), '')
  t.after(() => rmSync(join(FAKE_HOME, '.codegraph'), { recursive: true, force: true }))

  const h = await harness(t)
  // A session whose workspace is the home directory: refused, and nothing is spawned.
  const atHome = createAgent(h, FAKE_HOME)
  const below = join(FAKE_HOME, 'some', 'workspace')
  mkdirSync(below, { recursive: true })
  const under = createAgent(h, below)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(h.spawned.length, 0, 'the home index must not start a server')
  assert.deepEqual(registeredTools(h), [], 'and must not register the tool')

  // The refusal the model sees names the rule, so it does not look like a broken plugin.
  // The refusal is only observable once some project is live (otherwise no tool is registered
  // at all, which the assertion above already covers), so check it after the project mounts.


  // A real project INSIDE the home directory still gets its own index served.
  const project = join(FAKE_HOME, 'work', 'api')
  mkdirSync(join(project, '.codegraph'), { recursive: true })
  writeFileSync(join(project, '.codegraph', 'codegraph.db'), '')
  const inProject = createAgent(h, project)
  assert.ok(await waitFor(() => registeredTools(h).length === 1 && h.spawned.length === 1))
  assert.equal(h.spawned[0].cwd, project)
  assert.deepEqual(registeredTools(h), ['mcp__codegraph__codegraph_explore'])

  // Now that a project exists, a session whose workspace resolves to the home index must still
  // be refused, and the reason must name the rule rather than looking like a broken plugin.
  const refused = await callTool(h, under.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
  assert.equal(refused.isError, true, 'a session that would inherit the home index must be refused')
  assert.match(textOf(refused), /home directory/)
  assert.match(textOf(refused), /allowHomeProject/)
  // The refused root is NOT the workspace, so the message must name the home directory as the
  // reason — saying "this workspace IS the home directory" about $HOME/some/workspace is false.
  const refusal = textOf(refused)
  assert.match(refusal, /its project is the home directory/, 'the refusal must attribute the refusal to the project root')
  assert.ok(refusal.includes(FAKE_HOME), 'and must name that root')
  assert.equal(
    refusal.includes(`${below} is the home directory`),
    false,
    'the workspace must never be presented as the home directory itself',
  )
  disposeAgent(h, atHome)
  disposeAgent(h, under)
  disposeAgent(h, inProject)
})

test('allowHomeProject serves the home index when the deployment asks for it', async (t) => {
  // The plugin-level counterpart of the CLI's --force. This is deliberately end-to-end rather
  // than a unit check of locateIndex: the option name is plumbing, and a typo there would leave
  // the documented escape hatch silently dead while every unit test still passed.
  mkdirSync(join(FAKE_HOME, '.codegraph'), { recursive: true })
  writeFileSync(join(FAKE_HOME, '.codegraph', 'codegraph.db'), '')
  t.after(() => rmSync(join(FAKE_HOME, '.codegraph'), { recursive: true, force: true }))

  const h = await harness(t, { allowHomeProject: true })
  const session = createAgent(h, join(FAKE_HOME, 'some', 'workspace'))
  assert.ok(await waitFor(() => registeredTools(h).length === 1 && h.spawned.length === 1), 'the home index must be served')
  assert.equal(h.spawned[0].cwd, FAKE_HOME, 'and the server runs with the home directory as its cwd')
  const result = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
  assert.equal(result.isError, false, 'and the session may call it')
  disposeAgent(h, session)
})

test('the watcher honours allowHomeProject when the index appears later', async (t) => {
  // The mount path and the watcher path both resolve the workspace, and they must be given the
  // SAME configuration. When they disagree, a deployment that set allowHomeProject waits forever
  // on a home index created after the session opened — the escape hatch works only by accident,
  // when the index happens to exist already. That is why this case is tested separately from the
  // "index already present" one above.
  rmSync(join(FAKE_HOME, '.codegraph'), { recursive: true, force: true })
  const h = await harness(t, { allowHomeProject: true })
  const session = createAgent(h, join(FAKE_HOME, 'late', 'workspace'))
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(h.spawned.length, 0, 'nothing to serve yet')
  assert.equal(session.agent ? registeredTools(h).length : 0, 0)

  // Now the index appears, exactly as `codegraph init --force -- ~` would create it.
  mkdirSync(join(FAKE_HOME, '.codegraph'), { recursive: true })
  writeFileSync(join(FAKE_HOME, '.codegraph', 'codegraph.db'), '')
  t.after(() => rmSync(join(FAKE_HOME, '.codegraph'), { recursive: true, force: true }))

  assert.ok(
    await waitFor(() => registeredTools(h).length === 1 && h.spawned.length === 1),
    'the watcher must pick up the home index that appeared after the session started',
  )
  assert.equal(h.spawned[0].cwd, FAKE_HOME)
  disposeAgent(h, session)
})

test('an unindexed workspace directory that does not exist behaves the same', async (t) => {
  const h = await harness(t)
  const session = createAgent(h, join(tmpdir(), 'cgraph-int-does-not-exist'))
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(h.spawned.length, 0)
  assert.deepEqual(registeredTools(h), [])
  disposeAgent(h, session)
})

test('a session with no cwd is skipped without watching anything', async (t) => {
  const h = await harness(t)
  const session = createAgent(h, undefined)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(h.spawned.length, 0)
  assert.deepEqual(registeredTools(h), [])
  disposeAgent(h, session)
})

test('an indexed project registers the tool and lets that session call it', async (t) => {
  const h = await harness(t)
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  assert.ok(await waitFor(() => registeredTools(h).length === 1), 'the tool must register once a project is live')
  assert.deepEqual(registeredTools(h), ['mcp__codegraph__codegraph_explore'])
  assert.equal(h.spawned.length, 1)
  assert.equal(h.spawned[0].cwd, root, 'the server runs with the project root as its cwd')

  const result = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'hello' })
  assert.equal(result.isError, false)
  assert.match(textOf(result), /stub result for hello/)

  // The session's prompt section names the project the tools come from.
  const assembly = await h.systemPrompt.assemble({ agent: session.agent, scope: session.agent })
  const sections = assembly.sections.map((section) => section.text).join('\n')
  assert.match(sections, /CodeGraph: this project is indexed/)
  assert.match(sections, new RegExp(root.replaceAll('/', '\\/')))

  disposeAgent(h, session)
})

test('two sessions in one project share a single server process', async (t) => {
  const h = await harness(t)
  const root = makeProject(t, { indexed: true })
  const a = createAgent(h, root)
  const b = createAgent(h, root)
  assert.ok(await waitFor(() => h.spawned.length === 1 && registeredTools(h).length === 1))
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(h.spawned.length, 1, 'one process must serve both sessions')

  assert.match(textOf(await callTool(h, a.agent, 'mcp__codegraph__codegraph_explore', { query: 'one' })), /stub result for one/)
  assert.match(textOf(await callTool(h, b.agent, 'mcp__codegraph__codegraph_explore', { query: 'two' })), /stub result for two/)

  // Disposing one session keeps the process and the other session working.
  disposeAgent(h, a)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(h.spawned.length, 1, 'the shared process must not be restarted or replaced')
  assert.match(textOf(await callTool(h, b.agent, 'mcp__codegraph__codegraph_explore', { query: 'still-here' })), /still-here/)
  disposeAgent(h, b)
  assert.ok(await waitFor(() => registeredTools(h).length === 0), 'the last release unregisters the tool')
})

test('an index created during a session lifts the refusal live', async (t) => {
  const h = await harness(t)
  const root = makeProject(t, { indexed: false })
  const session = createAgent(h, root)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(h.spawned.length, 0)

  // Simulate `codegraph init` running in the session's project.
  mkdirSync(join(root, '.codegraph'), { recursive: true })
  writeFileSync(join(root, '.codegraph', 'codegraph.db'), '')

  assert.ok(await waitFor(() => registeredTools(h).length === 1), 'the tool must appear without restarting the session')
  assert.equal(h.spawned.length, 1)
  assert.equal(h.spawned[0].cwd, root)
  const result = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'fresh' })
  assert.equal(result.isError, false, 'the same session must be able to call it immediately')
  assert.match(textOf(result), /stub result for fresh/)
  disposeAgent(h, session)
})

test('a disabled plugin does nothing at all', async (t) => {
  const h = await harness(t, { enabled: false })
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(h.spawned.length, 0)
  assert.deepEqual(registeredTools(h), [])
  disposeAgent(h, session)
})

test('an invalid configuration is refused without failing the plugin entry', async (t) => {
  // The loader validates the row against the Config schema alone, so a value the schema admits but
  // the plugin cannot serve (`toolCallTimeoutMs: 0` here) used to reach `throw` — which the loader
  // reports as an entry that did not activate, and the desktop app escalates that into a refused
  // boot plus a profile recovery flow. Refusing to serve is the correct severity, so this test
  // asserts BOTH halves: nothing is served, and apply() returns instead of throwing.
  const h = await harness(t, { toolCallTimeoutMs: 0 })
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(h.spawned.length, 0, 'an invalid configuration must start no process')
  assert.deepEqual(registeredTools(h), [], 'and register no tool')
  disposeAgent(h, session)
})

test('an unknown configuration key is refused the same way', async (t) => {
  // schemastery keeps unknown keys verbatim, so `toolCallTimeoutsMs` (one `s`) used to be accepted
  // and silently do nothing.
  const h = await harness(t, { toolCallTimeoutsMs: 1_000 })
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(h.spawned.length, 0)
  assert.deepEqual(registeredTools(h), [])
  disposeAgent(h, session)
})

test('a failed project connection is retried on the next index check', async (t) => {
  let attempts = 0
  const h = await harness(t, {
    argvBuilder: () => {
      attempts += 1
      // The first start fails the way a transient npx/npm failure does; the retry works.
      return attempts === 1 ? [process.execPath, '-e', 'process.exit(3)'] : [process.execPath, STUB]
    },
  })
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  assert.ok(await waitFor(() => registeredTools(h).length === 1, 8_000), 'the retry must mount the project')
  assert.equal(h.spawned.length, 2, 'the failed attempt plus the successful retry')
  const result = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'retried' })
  assert.equal(result.isError, false, 'and the session must be usable')
  assert.match(textOf(result), /stub result for retried/)
  disposeAgent(h, session)
})

test('a tool the server adds after a session is mounted reaches the registry', async (t) => {
  // This is the PRODUCTION wiring, not a test-owned subscription: the plugin attaches one listener
  // per hub, and that listener rebuilds the aggregate's registrations when the server changes its
  // tool list. Before that wiring existed the listener API was dead code and a server upgrade
  // never reached the model.
  process.env.STUB_LIST_EXTRA_ON_CALL = '1'
  t.after(() => { delete process.env.STUB_LIST_EXTRA_ON_CALL })
  const h = await harness(t)
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  assert.ok(await waitFor(() => registeredTools(h).length === 1), 'the initial tool set must register first')
  assert.deepEqual(registeredTools(h), ['mcp__codegraph__codegraph_explore'])

  // The first call makes the server publish an extra tool and announce it.
  const before = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'before' })
  assert.equal(before.isError, false, 'the mounted session must still work')

  assert.ok(
    await waitFor(() => registeredTools(h).includes('mcp__codegraph__codegraph_node')),
    'the added tool must reach the registry without restarting anything',
  )
  assert.ok(
    registeredTools(h).includes('mcp__codegraph__codegraph_explore'),
    'and the tool that was already registered must stay',
  )
  disposeAgent(h, session)
})

test('the optional diagnostic tool registers and reports this session\'s state', async (t) => {
  // This tool is registered on the ROOT context, so it exercises the registry's own schema
  // validation directly — the one place a mistake in the schemas would abort plugin activation
  // for the whole profile.
  const h = await harness(t, { diagnosticTool: true })
  const root = makeProject(t, { indexed: true })
  const session = createAgent(h, root)
  assert.ok(await waitFor(() => registeredTools(h).includes('codegraph_project_status')))
  assert.ok(await waitFor(() => registeredTools(h).includes('mcp__codegraph__codegraph_explore')))
  const result = await callTool(h, session.agent, 'codegraph_project_status', {})
  const text = textOf(result)
  assert.match(text, /liveInstances/)
  assert.match(text, /initHint/)
  assert.match(text, /"state": "mounted"/)
  // The flag decides whether anything is served, so it belongs in the report a user is told to
  // read when something looks wrong.
  assert.match(text, /"allowHomeProject": false/)
  disposeAgent(h, session)
})

test('the CLI probe is opt-in: it does not run at activation unless the row asks', async (t) => {
  // The activation-time probe is what item 1 turned off by default, so this pins the row gate
  // itself rather than the probe's internals.
  const off = await harness(t)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(off.spawned.length, 0, 'the default row must not probe at activation')

  const on = await harness(t, { cliProbe: true })
  assert.ok(await waitFor(() => on.spawned.length >= 1), 'cliProbe: true must run the probe')
  assert.deepEqual(on.spawned[0].argv.slice(1), ['-y', 'codegraph-stub@0.0.0', 'version'])
  assert.equal(on.spawned.length, 1, 'the probe is the only process a probe-only activation starts')
})

test('an unreadable index directory is refused as unreadable, and that refusal clears once fixed', async (t) => {
  const h = await harness(t)

  const blockedRoot = makeProject(t, { indexed: false })
  const blocked = join(blockedRoot, '.codegraph')
  mkdirSync(blocked, { recursive: true })
  chmodSync(blocked, 0o000)

  let unreadable = false
  try { readdirSync(blocked) } catch { unreadable = true }
  if (!unreadable) {
    chmodSync(blocked, 0o700)
    t.skip('this environment (root, or a non-POSIX platform) cannot make a directory unreadable')
    return
  }

  // The live project is created ONLY after the capability check above: a `t.skip()` must not
  // leave a mounted child process behind, because that keeps the whole file's event loop alive.
  const live = makeProject(t, { indexed: true })
  const liveSession = createAgent(h, live)
  assert.ok(await waitFor(() => registeredTools(h).length === 1))

  const session = createAgent(h, blockedRoot)
  try {
    const first = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
    assert.equal(first.isError, true)
    const firstText = textOf(first)
    assert.match(firstText, /could not be read/, 'the refusal must name the unreadable index, not "no index"')
    assert.match(firstText, /ancestor project's index/)
    assert.ok(firstText.includes(blockedRoot) && firstText.includes('.codegraph'), 'and must name the exact directory')

    // Fix the directory (still no index inside). The watcher's next tick must clear the cached
    // diagnosis, so the refusal stops claiming an unreadable index the user has already fixed.
    chmodSync(blocked, 0o700)
    let secondText
    assert.ok(
      await waitFor(async () => {
        const next = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
        secondText = textOf(next)
        return !/could not be read/.test(secondText)
      }, 4_000),
      'the stale unreadable refusal must clear after the directory is fixed',
    )
    assert.match(secondText, /no CodeGraph index exists/)
  } finally {
    // Always restore access and release both sessions, even when an assertion failed: a live
    // hub keeps a child process alive and would otherwise hang the whole test file.
    chmodSync(blocked, 0o700)
    disposeAgent(h, session)
    disposeAgent(h, liveSession)
  }
})

test('after pollMaxMs expiry the refusal asks for a reopen, and a late index is not picked up', async (t) => {
  // The give-up horizon is a real boundary: once the watcher stops, an index created afterwards
  // is NOT enabled live, and the refusal must say so instead of promising "within a few seconds".
  const h = await harness(t, { pollIntervalMs: 250, pollMaxMs: 100 })
  const live = makeProject(t, { indexed: true })
  const liveSession = createAgent(h, live)
  assert.ok(await waitFor(() => registeredTools(h).length === 1))

  const root = makeProject(t, { indexed: false })
  const session = createAgent(h, root)
  try {
    // The first tick lands at 250ms, by which time the 100ms horizon has already passed.
    let expiredText
    assert.ok(
      await waitFor(async () => {
        const refused = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
        expiredText = textOf(refused)
        return /stopped watching for one/.test(expiredText)
      }, 4_000),
      'the session must reach waiting-expired',
    )
    assert.match(expiredText, /reopen the session/)

    // Indexing now must change nothing: the watcher was stopped by pollMaxMs.
    const spawnedBefore = h.spawned.length
    mkdirSync(join(root, '.codegraph'), { recursive: true })
    writeFileSync(join(root, '.codegraph', 'codegraph.db'), '')
    await new Promise((resolve) => setTimeout(resolve, 700))
    const after = await callTool(h, session.agent, 'mcp__codegraph__codegraph_explore', { query: 'x' })
    assert.equal(after.isError, true, 'a late index must not be served after the watcher gave up')
    assert.match(textOf(after), /reopen the session/)
    assert.equal(h.spawned.length, spawnedBefore, 'no server may start after the watcher gave up')
  } finally {
    disposeAgent(h, session)
    disposeAgent(h, liveSession)
  }
})
