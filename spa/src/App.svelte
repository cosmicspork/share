<script lang="ts">
  import { Empty, LoadGate, Row, SectionNav, Segmented, SideButton } from '@tracon/ui/svelte';
  import { onMount } from 'svelte';
  import Docs from './Docs.svelte';
  import Fab from './Fab.svelte';
  import ItemEditor from './ItemEditor.svelte';
  import NewItem, { type Prefill } from './NewItem.svelte';
  import { explain, share, type Item, type Kind } from './lib/api';
  import { copy } from './lib/copy';
  import { bytes, count, fromNow } from './lib/format';
  import { formatRoute, parseRoute, type Route } from './lib/route';
  import { sharedUrl } from './lib/shared-in';

  type Filter = Kind | 'all';
  type Notice = { tone: 'ok' | 'crit' | ''; text: string; url?: string };

  const filters: { value: Filter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'bundle', label: 'Bundles' },
    { value: 'paste', label: 'Pastes' },
    { value: 'link', label: 'Links' }
  ];

  let status = $state({ loaded: false, error: null as string | null });
  let retrying = $state(false);
  let items = $state<Item[]>([]);
  let filter = $state<Filter>('all');
  let query = $state('');
  let openSlug = $state<string | null>(null);
  let creating = $state<{ kind: Kind; prefill: Prefill } | null>(null);
  let notice = $state<Notice | null>(null);
  // What is published, or the private documents: the hash says which, and which document.
  let route = $state<Route>(parseRoute(window.location.hash));

  const sections: { value: Route['view']; label: string }[] = [
    { value: 'items', label: 'Published' },
    { value: 'docs', label: 'Documents' }
  ];

  function go(next: Route, replace = false) {
    const url = formatRoute(next) || window.location.pathname;
    if (replace) window.history.replaceState(null, '', url);
    else window.history.pushState(null, '', url);
    route = next;
    if (!replace) window.scrollTo(0, 0);
  }

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return items.filter(
      (i) =>
        (filter === 'all' || i.kind === filter) &&
        (q === '' || [i.slug, i.title ?? '', i.target ?? ''].some((s) => s.toLowerCase().includes(q)))
    );
  });
  // The content host is not the page's own; an item's URL is the only place it is said.
  const host = $derived(items[0] ? new URL(items[0].url).host : '');

  async function load() {
    try {
      items = await share.list();
      status = { loaded: true, error: null };
    } catch (e) {
      status = { loaded: status.loaded, error: explain(e) };
    }
  }

  async function retry() {
    retrying = true;
    await load();
    retrying = false;
  }

  onMount(() => {
    void load();
    // Back and forward, and a hash typed or followed.
    // A hash change is told twice, as popstate and as hashchange.
    const moved = () => {
      const next = parseRoute(window.location.hash);
      if (formatRoute(next) !== formatRoute(route)) route = next;
    };
    window.addEventListener('popstate', moved);
    window.addEventListener('hashchange', moved);
    // Opened from another app's share sheet (the manifest's share_target).
    const url = sharedUrl(window.location.search);
    if (url) {
      creating = { kind: 'link', prefill: { url } };
      window.history.replaceState(null, '', window.location.pathname);
      route = { view: 'items' };
    }
    return () => {
      window.removeEventListener('popstate', moved);
      window.removeEventListener('hashchange', moved);
    };
  });

  function about(item: Item): string {
    return item.kind === 'link' ? (item.target ?? '') : (item.title ?? '');
  }

  function detail(item: Item): string {
    if (item.kind === 'bundle') {
      return `${count(item.file_count, 'file')} · ${bytes(item.size)}${item.sandbox ? '' : ' · no sandbox'}`;
    }
    if (item.kind === 'paste') return `${(item.content_type ?? 'text/plain').replace(/^text\/(x-)?/, '')} · ${bytes(item.size)}`;
    return '';
  }

  function expires(item: Item): string {
    if (item.expires_at === null) return '';
    if (item.expired) return 'expired';
    return `expires ${fromNow(new Date(item.expires_at))}`;
  }

  /** Say something happened to a URL, with it copied when the browser allows. */
  async function announce(lead: string, url: string, warning: string | null = null) {
    const copied = await copy(url);
    notice = warning
      ? { tone: 'crit', text: `${lead}, but check it: ${warning}`, url }
      : copied
        ? { tone: 'ok', text: `${lead} and copied`, url }
        : { tone: 'ok', text: `${lead}. Copy it from here:`, url };
  }

  function created(item: Item, warning: string | null) {
    creating = null;
    openSlug = null;
    void announce(item.kind === 'bundle' ? 'Published' : 'Created', item.url, warning);
    void load();
  }

  function saved(item: Item) {
    items = items.map((i) => (i.slug === item.slug ? item : i));
    openSlug = null;
    notice = { tone: 'ok', text: `Saved /${item.slug}` };
    void load();
  }

  function deleted(item: Item) {
    items = items.filter((i) => i.slug !== item.slug);
    openSlug = null;
    notice = { tone: 'ok', text: `Deleted /${item.slug}` };
  }

  function start(kind: Kind, prefill: Prefill = {}) {
    notice = null;
    creating = { kind, prefill };
    window.scrollTo(0, 0);
  }
</script>

<main>
  <SectionNav {sections} value={route.view} label="What to look at" onchange={(view) => go(view === 'docs' ? { view, space: null, slug: null } : { view })} />

  {#if route.view === 'docs'}
    <Docs {route} ongo={go} />
  {:else}
  {#if notice}
    <div class="banner {notice.tone}" role={notice.tone === 'crit' ? 'alert' : 'status'}>
      {notice.text}
      {#if notice.url}
        <!-- Selected on focus, so it can be copied by hand where the clipboard is refused. -->
        <input class="input mono copied" type="text" readonly aria-label="The URL" value={notice.url} onfocus={(e) => e.currentTarget.select()} />
      {/if}
      <button class="lnk" type="button" onclick={() => (notice = null)}>Dismiss</button>
    </div>
  {/if}

  {#if creating}
    {#key creating}
      <NewItem
        kind={creating.kind}
        onkind={(kind) => creating && (creating = { ...creating, kind })}
        {items}
        {host}
        prefill={creating.prefill}
        oncreated={created}
        oncancel={() => (creating = null)}
        onerror={(text) => (notice = { tone: 'crit', text })}
      />
    {/key}
  {:else}
    <div class="phead">
      <div class="h4">
        share
        <b>{host ? `${host} · ` : ''}{shown.length === items.length ? count(items.length, 'item') : `${shown.length} of ${count(items.length, 'item')}`}</b>
      </div>
      <span class="grow"></span>
      <!-- On a narrow screen the floating + takes its place. -->
      <button class="btn p wide-only" type="button" onclick={() => start('bundle')}>New</button>
    </div>

    <div class="toolbar filters">
      <Segmented options={filters} value={filter} label="Kind" onchange={(f) => (filter = f)} />
      <input class="input grow" type="search" placeholder="Filter by slug, title or target" aria-label="Filter by slug, title or target" bind:value={query} />
    </div>


    <LoadGate {status} what="items" onretry={retry} {retrying}>
      {#if items.length === 0}
        <Empty>
          Nothing published yet.
          {#snippet action()}<button class="lnk" type="button" onclick={() => start('link')}>Create a link</button>{/snippet}
        </Empty>
      {:else if shown.length === 0}
        <Empty>Nothing matches.</Empty>
      {:else}
        <div class="list">
          {#each shown as item (item.slug)}
            <div class="entry" class:open={openSlug === item.slug}>
              <Row onclick={() => (openSlug = openSlug === item.slug ? null : item.slug)} expanded={openSlug === item.slug}>
                <span class="item">
                  <span class="tag kind">{item.kind}</span>
                  <span class="slug">/{item.slug}</span>
                  <span class="about">{about(item)}</span>
                  <span class="detail">{detail(item)}</span>
                  <span class="expires" class:crit={item.expired} class:set={item.expires_at !== null && !item.expired}>{expires(item)}</span>
                </span>
                {#snippet actions()}
                  <SideButton label="Copy the URL of {item.slug}" onclick={() => announce(`/${item.slug}`, item.url)}>copy</SideButton>
                  <a class="side" href={item.url} target="_blank" rel="noreferrer" aria-label="Open {item.slug} in a new tab">open</a>
                {/snippet}
              </Row>
              {#if openSlug === item.slug}
                <ItemEditor
                  {item}
                  onsaved={saved}
                  ondeleted={deleted}
                  onreplace={(i) => start('bundle', { slug: i.slug, title: i.title ?? '', replace: true })}
                  onerror={(text) => (notice = { tone: 'crit', text })}
                />
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </LoadGate>

    <Fab onpick={(kind) => start(kind)} />
  {/if}
  {/if}
</main>
