<script lang="ts">
  // One private document: read it, edit it, see what it was, and publish a
  // copy. Every write names the hash the page last read, so an edit made
  // elsewhere meanwhile is refused instead of overwritten.
  import { LoadGate, SectionNav, WordDiff } from '@tracon/ui/svelte';
  import { onMount } from 'svelte';
  import ExpiryField from './ExpiryField.svelte';
  import { explain, share, ShareError } from './lib/api';
  import { copy } from './lib/copy';
  import { call, expiresArg, kindLabel, type Doc, type Revision } from './lib/docs';
  import { fromItem, type Expiry } from './lib/expiry';
  import { ago, bytes, day, fromNow, moment } from './lib/format';
  import { docLink, type Route } from './lib/route';
  import { MAX_DOC_BYTES } from '../../src/shared/limits';

  type Tab = 'read' | 'edit' | 'history' | 'public';
  type Notice = { tone: 'ok' | 'crit' | ''; text: string; url?: string };

  let { space, slug, ongo, onleft }: { space: string; slug: string; ongo: (route: Route) => void; onleft: (text: string) => void } = $props();

  let status = $state({ loaded: false, error: null as string | null });
  let doc = $state<Doc | null>(null);
  let tab = $state<Tab>('read');
  let notice = $state<Notice | null>(null);
  let busy = $state(false);
  let confirming = $state<'delete' | 'unpublish' | null>(null);

  // Editing: the draft starts from the body last read and is kept across tabs.
  let draft = $state('');
  const dirty = $derived(doc !== null && draft !== doc.body);
  const draftSize = $derived(new TextEncoder().encode(draft).byteLength);

  // History.
  let revisions = $state<Revision[] | null>(null);
  let picked = $state<number | null>(null);
  let pair = $state<{ before: string; after: string } | null>(null);

  // Publishing.
  let publicSlug = $state('');
  let expiry = $state<Expiry>({ choice: '7d', custom: '' });
  let expiryTouched = $state(false);
  const expires = $derived(expiresArg(expiry));

  const tabs = $derived<{ value: Tab; label: string; count?: number }[]>([
    { value: 'read', label: 'Read' },
    { value: 'edit', label: dirty ? 'Edit •' : 'Edit' },
    { value: 'history', label: 'History', count: doc?.version },
    { value: 'public', label: doc?.public ? (doc.public.changed_since ? 'Public: out of date' : 'Public') : 'Publish' }
  ]);

  async function load(keepDraft = false) {
    try {
      const next = await call<Doc>(space, 'read', { slug, render: true });
      const untouched = !keepDraft || doc === null || draft === doc.body;
      doc = next;
      if (untouched) draft = next.body;
      status = { loaded: true, error: null };
    } catch (e) {
      status = { loaded: status.loaded, error: e instanceof ShareError && e.status === 404 ? `No document ${slug} here. If it was deleted, it is under Deleted for 30 days.` : explain(e) };
    }
  }

  // One document for the life of the component: the list keys it by space and slug.
  onMount(() => void load());

  /** Run a change, then read the document again. False when it was refused. */
  async function change(what: () => Promise<Notice | void>, keepDraft = false): Promise<boolean> {
    if (busy) return false;
    busy = true;
    notice = null;
    try {
      const said = await what();
      await load(keepDraft);
      revisions = null;
      picked = null;
      pair = null;
      if (said) notice = said;
      return true;
    } catch (e) {
      notice = {
        tone: 'crit',
        text: e instanceof ShareError && e.code === 'conflict' ? 'It changed somewhere else since this page read it, so nothing was written. Load the latest, then make the change again.' : explain(e)
      };
      return false;
    } finally {
      busy = false;
    }
  }

  const save = () =>
    change(async () => {
      const made = await call<{ version: number }>(space, 'write', { slug, body: draft, format: doc!.format, if_hash: doc!.hash });
      draft = doc!.body;
      return { tone: 'ok', text: `Saved as version ${made.version}` };
    });

  function latest() {
    draft = doc?.body ?? '';
    void load();
    notice = null;
  }

  const setArchived = (archived: boolean) =>
    change(async () => {
      await call(space, 'archive', { slug, archived, if_hash: doc!.hash });
      return { tone: 'ok', text: archived ? 'Archived: left out of the list and of search, and still here to read.' : 'Restored' };
    }, true);

  async function remove() {
    busy = true;
    try {
      const gone = await call<{ still_public?: string }>(space, 'delete', { slug, if_hash: doc!.hash });
      onleft(`Deleted ${slug}. It can be brought back for 30 days.${gone.still_public ? ` Its public copy is still up at ${gone.still_public}.` : ''}`);
    } catch (e) {
      notice = { tone: 'crit', text: explain(e) };
      confirming = null;
    } finally {
      busy = false;
    }
  }

  // ---- history ---------------------------------------------------------------

  async function loadHistory() {
    try {
      revisions = (await call<{ revisions: Revision[] }>(space, 'history', { slug })).revisions;
    } catch (e) {
      notice = { tone: 'crit', text: explain(e) };
    }
  }

  $effect(() => {
    if (tab === 'history' && revisions === null && doc !== null) void loadHistory();
  });

  const body = async (version: number) => (await call<Required<Revision>>(space, 'revision', { slug, version })).body;

  async function pick(version: number) {
    if (picked === version) {
      picked = null;
      pair = null;
      return;
    }
    picked = version;
    pair = null;
    try {
      const older = revisions?.find((r) => r.version < version)?.version;
      const [before, after] = await Promise.all([older === undefined ? '' : body(older), body(version)]);
      if (picked === version) pair = { before, after };
    } catch (e) {
      notice = { tone: 'crit', text: explain(e) };
    }
  }

  const restore = (rev: Revision) =>
    change(async () => {
      const made = await call<{ version: number }>(space, 'write', { slug, body: await body(rev.version), format: rev.format, if_hash: doc!.hash });
      return { tone: 'ok', text: `Version ${rev.version} is back, as version ${made.version}` };
    });

  // ---- the public copy -------------------------------------------------------

  const publish = () =>
    change(async () => {
      const first = doc!.public === null;
      const made = await call<{ url: string }>(space, 'publish', {
        slug,
        if_hash: doc!.hash,
        ...(first && publicSlug.trim() ? { public_slug: publicSlug.trim() } : {}),
        ...(first || expiryTouched ? { expires: expires! } : {})
      });
      expiryTouched = false;
      const copied = await copy(made.url);
      return { tone: 'ok', text: copied ? 'Published and copied' : 'Published. Copy it from here:', url: made.url };
    }, true);

  const unpublish = () =>
    change(async () => {
      confirming = null;
      await share.remove(doc!.public!.slug);
      return { tone: 'ok', text: 'Unpublished: its URL no longer works. The document is still here.' };
    }, true);

  /** A link to another document opens here; any other opens in a tab of its own. */
  function followed(event: MouseEvent) {
    const a = (event.target as HTMLElement).closest('a');
    const href = a?.getAttribute('href');
    if (!href || href.startsWith('#') || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    const to = docLink(href);
    if (to) ongo({ view: 'docs', space: to.space, slug: to.slug });
    else if (/^(https?:|mailto:)/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
  }

  function leaving(event: BeforeUnloadEvent) {
    if (dirty) event.preventDefault();
  }
</script>

<svelte:window onbeforeunload={leaving} />

<div class="crumb">
  <button class="lnk" type="button" onclick={() => ongo({ view: 'docs', space, slug: null })}>← Documents</button>
  <span>{space} / {slug}</span>
</div>

{#if notice}
  <div class="banner {notice.tone}" role={notice.tone === 'crit' ? 'alert' : 'status'}>
    {notice.text}
    {#if notice.url}
      <input class="input mono copied" type="text" readonly aria-label="The URL" value={notice.url} onfocus={(e) => e.currentTarget.select()} />
    {/if}
    {#if notice.tone === 'crit' && dirty}<button class="lnk" type="button" onclick={latest}>Load the latest</button>{/if}
    <button class="lnk" type="button" onclick={() => (notice = null)}>Dismiss</button>
  </div>
{/if}

<LoadGate {status} what="the document" onretry={() => load()}>
  {#if doc}
    <div class="phead dochead">
      <h1 class="doctitle">{doc.title}</h1>
      <span class="grow"></span>
      {#if doc.archived}<span class="tag">archived</span>{/if}
      {#if doc.format === 'html'}<span class="tag">page</span>{/if}
      {#if doc.public}<span class="tag">public</span>{/if}
    </div>
    <div class="dim stamp">
      {kindLabel(doc.kind)} · version {doc.version} · updated {ago(doc.updated_at)} by {doc.updated_by}
    </div>

    <SectionNav sections={tabs} value={tab} label="Document" onchange={(t) => (tab = t)} />

    {#if tab === 'read'}
      {#if doc.format === 'html'}
        <div class="panel on-s1">
          <span>This document is a page. It opens on its own, shut off from this one and able to load nothing.</span>
          <div class="foot plain">
            <a class="btn" href="./docs/{encodeURIComponent(space)}/{encodeURIComponent(slug)}/" target="_blank" rel="noreferrer">Open the page</a>
            <span class="dim">{bytes(new TextEncoder().encode(doc.body).byteLength)} · its source is under Edit</span>
          </div>
        </div>
      {:else}
        <!-- Rendered by the server with HTML escaped (src/markdown.ts); the page's CSP runs no script from it either. -->
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <article class="prose" onclick={followed}>{@html doc.html ?? ''}</article>
      {/if}

      {#if confirming === 'delete'}
        <div class="confirm tone-crit" role="alertdialog" aria-label="Delete {slug}">
          <span>Delete <b class="mono-text">{slug}</b>? It can be brought back for 30 days.{doc.public ? ' Its public copy stays up until you unpublish it.' : ''}</span>
          <span class="spacer"></span>
          <button class="lnk" type="button" onclick={() => (confirming = null)} disabled={busy}>Keep it</button>
          <button class="btn d" type="button" onclick={remove} disabled={busy}>Delete</button>
        </div>
      {:else}
        <div class="foot">
          <span class="dim stamp">Created {day(doc.created_at)} by {doc.created_by}</span>
          <span class="spacer"></span>
          <button class="lnk" type="button" onclick={() => setArchived(!doc!.archived)} disabled={busy}>{doc.archived ? 'Restore from the archive' : 'Archive'}</button>
          <button class="lnk d" type="button" onclick={() => (confirming = 'delete')} disabled={busy}>Delete</button>
        </div>
      {/if}
    {:else if tab === 'edit'}
      <label class="field">
        <span class="label">{doc.format === 'html' ? 'Page source' : 'Markdown'} <span class="mono-text" class:crit={draftSize > MAX_DOC_BYTES}>{bytes(draftSize)} of {bytes(MAX_DOC_BYTES)}</span></span>
        <textarea class="input mono paste body" rows="24" spellcheck={doc.format === 'markdown'} aria-label="The document's text" bind:value={draft}></textarea>
      </label>
      <div class="foot">
        <span class="dim stamp">{dirty ? 'Unsaved changes. The version it replaces stays in History.' : 'No changes.'}</span>
        <span class="spacer"></span>
        {#if dirty}<button class="lnk" type="button" onclick={() => (draft = doc!.body)} disabled={busy}>Discard changes</button>{/if}
        <button class="btn p" type="button" onclick={save} disabled={!dirty || busy || draftSize > MAX_DOC_BYTES || draft.trim() === ''}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    {:else if tab === 'history'}
      {#if revisions === null}
        <div class="empty" role="status">Loading its history…</div>
      {:else}
        <ul class="revs">
          {#each revisions as rev (rev.version)}
            <li class:open={picked === rev.version}>
              <button class="rev" type="button" aria-expanded={picked === rev.version} onclick={() => pick(rev.version)}>
                <span class="v">v{rev.version}</span>
                <span class="when">{moment(new Date(rev.at))}</span>
                <span class="by">{rev.by}</span>
                <span class="what">{rev.version === doc.version ? 'current' : rev.title}</span>
              </button>
              {#if picked === rev.version}
                <div class="change">
                  {#if pair === null}
                    <div class="empty" role="status">Loading version {rev.version}…</div>
                  {:else}
                    <div class="dim stamp">{pair.before === '' && rev.version === revisions.at(-1)?.version ? 'As it was first written' : 'What this version changed'}</div>
                    <WordDiff before={pair.before} after={pair.after} />
                    {#if rev.version !== doc.version}
                      <div class="foot plain">
                        <span class="dim stamp">{dirty ? 'Save or discard your unsaved changes first.' : 'Restoring writes it as a new version; nothing is lost.'}</span>
                        <span class="spacer"></span>
                        <button class="btn" type="button" onclick={() => restore(rev)} disabled={busy || dirty}>Restore this version</button>
                      </div>
                    {/if}
                  {/if}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      {#if doc.public}
        <div class="panel on-s1">
          <dl class="kv">
            <dt>Public at</dt>
            <dd><a class="lnk" href={doc.public.url} target="_blank" rel="noreferrer">{doc.public.url}</a></dd>
            <dt>Published</dt>
            <dd>{moment(new Date(doc.public.published_at))}</dd>
            <dt>Expires</dt>
            <dd>{doc.public.expires_at === null ? 'never' : `${moment(new Date(doc.public.expires_at))}, ${fromNow(new Date(doc.public.expires_at))}`}</dd>
          </dl>
          {#if doc.public.changed_since}
            <div class="confirm tone-wait" role="status">Edited since. The public copy is still the older text until you publish again.</div>
          {:else}
            <span class="dim">The public copy is this version.</span>
          {/if}
          {#if dirty}<span class="note">Unsaved changes are not published: what is published is the saved version.</span>{/if}
          {#if expiryTouched}
            <ExpiryField id="publish-{slug}" value={expiry} onchange={(next) => (expiry = next)} />
          {/if}
          {#if confirming === 'unpublish'}
            <div class="confirm tone-crit" role="alertdialog" aria-label="Unpublish {slug}">
              <span>Unpublish? <b class="mono-text">{doc.public.url}</b> stops working at once. The document stays here.</span>
              <span class="spacer"></span>
              <button class="lnk" type="button" onclick={() => (confirming = null)} disabled={busy}>Keep it public</button>
              <button class="btn d" type="button" onclick={unpublish} disabled={busy}>Unpublish</button>
            </div>
          {:else}
            <div class="foot">
              <button class="lnk" type="button" onclick={async () => (notice = { tone: 'ok', text: (await copy(doc!.public!.url)) ? 'Copied' : 'Copy it from here:', url: doc!.public!.url })}>Copy the URL</button>
              {#if !expiryTouched}<button class="lnk" type="button" onclick={() => {
                expiry = fromItem(doc!.public!.expires_at);
                expiryTouched = true;
              }}>Change when it expires</button>{/if}
              <span class="spacer"></span>
              <button class="lnk d" type="button" onclick={() => (confirming = 'unpublish')} disabled={busy}>Unpublish</button>
              <button class="btn p" type="button" onclick={publish} disabled={busy || expires === null || (!doc.public.changed_since && !expiryTouched)}>{busy ? 'Publishing…' : 'Publish again'}</button>
            </div>
          {/if}
        </div>
      {:else}
        <div class="panel on-s1">
          <span>Publishing puts a copy of version {doc.version} at a public URL. <b>Anyone with the link can read it.</b> Later edits stay private until you publish again.</span>
          <div class="fields">
            <label class="field grow">
              <span class="label">Public slug</span>
              <input class="input mono" type="text" maxlength="63" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="A random one" bind:value={publicSlug} />
              <span class="hint">The end of its URL. It need not be the document's own slug.</span>
            </label>
            <div class="grow2">
              <ExpiryField id="publish-{slug}" value={expiry} onchange={(next) => (expiry = next)} />
            </div>
          </div>
          {#if dirty}<span class="note">Unsaved changes are not published: what is published is the saved version.</span>{/if}
          <div class="foot">
            <span class="dim stamp">{doc.format === 'html' ? 'Published as a sandboxed page.' : 'Published as a Markdown paste.'}</span>
            <span class="spacer"></span>
            <button class="btn p" type="button" onclick={publish} disabled={busy || expires === null}>{busy ? 'Publishing…' : 'Publish'}</button>
          </div>
        </div>
      {/if}
    {/if}
  {/if}
</LoadGate>
