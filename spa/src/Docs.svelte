<script lang="ts">
  // The private documents of one space: by kind, searched by their words,
  // with the archived and the deleted a step away. A space is a set of
  // documents of its own; the one in view is always named, and nothing here
  // shows two at once.
  import { Empty, LoadGate, Row, SectionHeader, Segmented, SideButton } from '@tracon/ui/svelte';
  import { onMount } from 'svelte';
  import DocImport from './DocImport.svelte';
  import DocPage from './DocPage.svelte';
  import NewDoc from './NewDoc.svelte';
  import { explain } from './lib/api';
  import { byKind, call, DOC_KINDS, kindLabel, OTHER, spaces as loadSpaces, type DocAbout, type Hit, type Space } from './lib/docs';
  import { ago, count, day, fromNow } from './lib/format';
  import type { Route } from './lib/route';

  type View = 'current' | 'archived' | 'deleted';

  let { route, ongo }: { route: Extract<Route, { view: 'docs' }>; ongo: (route: Route, replace?: boolean) => void } = $props();

  const views: { value: View; label: string }[] = [
    { value: 'current', label: 'Current' },
    { value: 'archived', label: 'Archived' },
    { value: 'deleted', label: 'Deleted' }
  ];

  let spacesStatus = $state({ loaded: false, error: null as string | null });
  let spaces = $state<Space[]>([]);
  let status = $state({ loaded: false, error: null as string | null });
  let docs = $state<DocAbout[]>([]);
  let view = $state<View>('current');
  let kind = $state('all');
  let query = $state('');
  let hits = $state<Hit[] | null>(null);
  let searching = $state(false);
  let mode = $state<'list' | 'new' | 'import'>('list');
  let notice = $state<{ tone: 'ok' | 'crit'; text: string } | null>(null);

  const space = $derived(spaces.find((s) => s.id === route.space) ?? null);
  const words = $derived(query.trim());
  // Full-text search is of the current documents; the archived and the deleted are filtered by name.
  const fullText = $derived(view === 'current' && words !== '');
  const shown = $derived(
    docs.filter((d) => (kind === 'all' || d.kind === kind) && (view === 'current' || words === '' || [d.slug, d.title].some((s) => s.toLowerCase().includes(words.toLowerCase()))))
  );
  const groups = $derived(byKind(shown));
  const kinds = $derived([...DOC_KINDS.map((k) => k.kind), OTHER].map((k) => ({ kind: k, n: docs.filter((d) => d.kind === k).length })).filter((k) => k.n > 0 || k.kind === kind));

  onMount(async () => {
    try {
      spaces = await loadSpaces();
      spacesStatus = { loaded: true, error: null };
    } catch (e) {
      spacesStatus = { loaded: false, error: explain(e) };
    }
  });

  // With no space in the address, the first one is opened.
  $effect(() => {
    if (spacesStatus.loaded && route.space === null && spaces[0]) ongo({ view: 'docs', space: spaces[0].id, slug: null }, true);
  });

  let asked = 0;
  async function load() {
    if (!space) return;
    const mine = ++asked;
    try {
      const got = (await call<{ docs: DocAbout[] }>(space.id, 'list', view === 'deleted' ? { deleted: true } : { archived: view === 'archived' })).docs;
      if (mine !== asked) return;
      docs = got;
      status = { loaded: true, error: null };
    } catch (e) {
      if (mine === asked) status = { loaded: status.loaded, error: explain(e) };
    }
  }

  // Another space or another view is another list. Leaving a document comes back to a fresh one.
  $effect(() => {
    void [space?.id, view, route.slug];
    if (!space || route.slug !== null) return;
    status = { loaded: false, error: null };
    docs = [];
    void load();
  });

  let sought = 0;
  $effect(() => {
    const [id, q, k] = [space?.id, words, kind];
    if (!id || !fullText) {
      hits = null;
      searching = false;
      return;
    }
    const mine = ++sought;
    // Punctuation alone has no word to look for, which the server would refuse.
    if (!/[\p{L}\p{N}_]/u.test(q)) {
      hits = [];
      searching = false;
      return;
    }
    searching = true;
    const timer = setTimeout(async () => {
      try {
        const found = (await call<{ hits: Hit[] }>(id, 'search', { query: q, limit: 50, ...(k === 'all' ? {} : { kind: k }) })).hits;
        if (mine === sought) hits = found;
      } catch (e) {
        if (mine === sought) {
          hits = [];
          notice = { tone: 'crit', text: explain(e) };
        }
      } finally {
        if (mine === sought) searching = false;
      }
    }, 200);
    return () => clearTimeout(timer);
  });

  const open = (slug: string) => ongo({ view: 'docs', space: space!.id, slug });

  function pickSpace(id: string) {
    query = '';
    kind = 'all';
    view = 'current';
    mode = 'list';
    notice = null;
    ongo({ view: 'docs', space: id, slug: null });
  }

  async function bringBack(doc: DocAbout) {
    try {
      await call(space!.id, 'undelete', { slug: doc.slug });
      notice = { tone: 'ok', text: `${doc.slug} is back, with its history.` };
      await load();
    } catch (e) {
      notice = { tone: 'crit', text: explain(e) };
    }
  }

  function back(text: string) {
    notice = { tone: 'ok', text };
    ongo({ view: 'docs', space: space!.id, slug: null });
  }
</script>

<LoadGate status={spacesStatus} what="your document spaces">
  {#if spaces.length === 0}
    <Empty>No document space is set up for you. Spaces are listed in the Worker's <span class="mono-text">SPACES</span> setting.</Empty>
  {:else if route.space !== null && !space}
    <Empty>
      You have no space called <span class="mono-text">{route.space}</span>.
      {#snippet action()}<button class="lnk" type="button" onclick={() => pickSpace(spaces[0]!.id)}>Open {spaces[0]!.label}</button>{/snippet}
    </Empty>
  {:else if space}
    {#if notice && route.slug === null}
      <div class="banner {notice.tone}" role={notice.tone === 'crit' ? 'alert' : 'status'}>
        {notice.text}
        <button class="lnk" type="button" onclick={() => (notice = null)}>Dismiss</button>
      </div>
    {/if}

    {#if route.slug !== null}
      {#key `${space.id}/${route.slug}`}
        <DocPage space={space.id} slug={route.slug} {ongo} onleft={back} />
      {/key}
    {:else if mode === 'new'}
      <NewDoc
        space={space.id}
        spaceLabel={space.label}
        taken={view === 'current' ? docs.map((d) => d.slug) : []}
        oncancel={() => (mode = 'list')}
        oncreated={(slug) => {
          mode = 'list';
          open(slug);
        }}
      />
    {:else if mode === 'import'}
      <DocImport
        space={space.id}
        spaceLabel={space.label}
        oncancel={() => {
          mode = 'list';
          void load();
        }}
        ondone={(text) => {
          mode = 'list';
          notice = { tone: 'ok', text };
          void load();
        }}
      />
    {:else}
      <div class="phead">
        <div class="h4">
          documents
          <b>{space.label} · {fullText ? (hits === null ? 'searching' : count(hits.length, 'match', 'matches')) : shown.length === docs.length ? count(docs.length, 'document') : `${shown.length} of ${count(docs.length, 'document')}`}</b>
        </div>
        <span class="grow"></span>
        {#if spaces.length > 1}
          <Segmented options={spaces.map((s) => ({ value: s.id, label: s.label }))} value={space.id} label="Space" onchange={pickSpace} />
        {/if}
        <button class="lnk" type="button" onclick={() => (mode = 'import')}>Import a folder</button>
        <button class="btn p" type="button" onclick={() => (mode = 'new')}>New</button>
      </div>

      <div class="toolbar filters">
        <Segmented options={views} value={view} label="Which documents" onchange={(v) => (view = v)} />
        <select class="select" aria-label="Kind" bind:value={kind}>
          <option value="all">All kinds</option>
          {#each kinds as k (k.kind)}<option value={k.kind}>{kindLabel(k.kind)} ({k.n})</option>{/each}
        </select>
        <input
          class="input grow"
          type="search"
          placeholder={view === 'current' ? 'Search the words in them' : 'Filter by slug or title'}
          aria-label={view === 'current' ? 'Search the words in the documents' : 'Filter by slug or title'}
          bind:value={query}
        />
      </div>

      <LoadGate {status} what="documents" onretry={load}>
        {#if fullText}
          {#if hits === null}
            <Empty loading>Searching…</Empty>
          {:else if hits.length === 0}
            <Empty>No current document has {words.includes(' ') ? 'those words' : 'that word'}{kind === 'all' ? '' : ` among the ${kindLabel(kind).toLowerCase()}`}. Archived ones are not searched.</Empty>
          {:else}
            <div class="list" class:stale={searching}>
              {#each hits as hit (hit.slug)}
                <Row onclick={() => open(hit.slug)}>
                  <span class="docrow hit">
                    <span class="slug">{hit.slug}</span>
                    <span class="about">{hit.title}</span>
                    <span class="expires">{day(hit.updated_at)}</span>
                    <span class="snippet">{hit.snippet}</span>
                  </span>
                </Row>
              {/each}
            </div>
          {/if}
        {:else if docs.length === 0}
          <Empty>
            {view === 'current' ? `Nothing in ${space.label} yet.` : view === 'archived' ? 'Nothing is archived.' : 'Nothing was deleted in the last 30 days.'}
            {#snippet action()}
              {#if view === 'current'}<button class="lnk" type="button" onclick={() => (mode = 'import')}>Import a folder</button>{/if}
            {/snippet}
          </Empty>
        {:else if shown.length === 0}
          <Empty>Nothing matches.</Empty>
        {:else}
          {#each groups as group (group.kind)}
            <SectionHeader detail={group.docs.length} class="kindhead">{group.label}</SectionHeader>
            <div class="list">
              {#each group.docs as doc (doc.slug)}
                <Row onclick={view === 'deleted' ? undefined : () => open(doc.slug)}>
                  <span class="docrow">
                    <span class="slug">{doc.slug}</span>
                    <span class="about">{doc.title}</span>
                    <span class="marks">
                      {#if doc.format === 'html'}<span class="tag">page</span>{/if}
                      {#if doc.is_public}<span class="tag">public</span>{/if}
                    </span>
                    <span class="expires">{doc.gone_after ? `gone ${fromNow(new Date(doc.gone_after))}` : ago(doc.updated_at)}</span>
                  </span>
                  {#snippet actions()}
                    {#if view === 'deleted'}<SideButton label="Bring back {doc.slug}" onclick={() => bringBack(doc)}>bring back</SideButton>{/if}
                  {/snippet}
                </Row>
              {/each}
            </div>
          {/each}
        {/if}
      </LoadGate>
    {/if}
  {/if}
</LoadGate>
