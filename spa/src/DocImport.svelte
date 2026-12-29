<script lang="ts">
  // Bring a folder of documents into a space: what `tracon doc export` writes,
  // <slug>.md with the archived ones under archive/, and <slug>.html beside
  // them. The folder is tried first, changing nothing, so what the import
  // would do is read before it is done.
  import { Toggle } from '@tracon/ui/svelte';
  import { explain } from './lib/api';
  import { pickedFromDrop, pickedFromInput, type Picked } from './lib/bundle';
  import { collect, importAll, tally, type DocFile, type ImportArgs, type Outcome } from './lib/doc-import';
  import { call } from './lib/docs';
  import { count } from './lib/format';

  let { space, spaceLabel, ondone, oncancel }: { space: string; spaceLabel: string; ondone: (summary: string) => void; oncancel: () => void } = $props();

  let folderInput: HTMLInputElement | undefined = $state();
  let over = $state(false);
  let name = $state('');
  let docs = $state<DocFile[]>([]);
  let skipped = $state<string[]>([]);
  let replace = $state(false);
  let trial = $state<Outcome[] | null>(null);
  let result = $state<Outcome[] | null>(null);
  let progress = $state<{ done: number; total: number; what: string } | null>(null);
  let error = $state<string | null>(null);
  // A newer run makes an older one's answer stale.
  let run = 0;
  let showAll = $state(false);
  const LISTED = 12;

  const shown = $derived(result ?? trial);
  const notable = $derived((shown ?? []).filter((o) => o.result !== 'unchanged'));
  const toChange = $derived((trial ?? []).filter((o) => o.result === 'added' || o.result === 'updated').length);

  const send = (args: ImportArgs) => call<{ result: Exclude<Outcome['result'], 'failed'> }>(space, 'import', args);

  async function go(dryRun: boolean) {
    const mine = ++run;
    error = null;
    progress = { done: 0, total: docs.length, what: dryRun ? 'Checking' : 'Importing' };
    try {
      const outcomes = await importAll(docs, { replace, dryRun }, (file) => file.text(), send, (done, total) => {
        if (mine === run) progress = { done, total, what: dryRun ? 'Checking' : 'Importing' };
      });
      if (mine !== run) return;
      if (dryRun) trial = outcomes;
      else result = outcomes;
    } catch (e) {
      if (mine === run) error = explain(e);
    } finally {
      if (mine === run) progress = null;
    }
  }

  function take(picked: Picked) {
    const found = collect(picked.entries);
    name = picked.name;
    docs = found.docs;
    skipped = found.skipped;
    trial = null;
    result = null;
    if (docs.length > 0) void go(true);
  }

  async function drop(event: DragEvent) {
    event.preventDefault();
    over = false;
    if (!event.dataTransfer) return;
    try {
      take(await pickedFromDrop(event.dataTransfer));
    } catch (e) {
      error = `Could not read what was dropped: ${explain(e)}`;
    }
  }

  function picked(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) take(pickedFromInput(input.files));
    input.value = '';
  }

  function setReplace(next: boolean) {
    replace = next;
    if (docs.length > 0 && result === null) void go(true);
  }
</script>

<section class="new" aria-label="Import documents into {spaceLabel}">
  <div class="phead">
    <div class="h4">Import documents <b>into {spaceLabel}</b></div>
    <span class="grow"></span>
    <button class="lnk" type="button" onclick={oncancel}>{result ? 'Close' : 'Cancel'}</button>
  </div>

  {#if error}<div class="banner crit" role="alert">{error}</div>{/if}

  {#if result === null}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="panel on-s1 drop"
      class:over
      ondragover={(e) => {
        e.preventDefault();
        over = true;
      }}
      ondragleave={() => (over = false)}
      ondrop={drop}
    >
      <div class="drop-text">
        <b>Drop a folder of documents</b>
        <small>Each <span class="mono-text">&lt;slug&gt;.md</span> or <span class="mono-text">&lt;slug&gt;.html</span> is a document; those under <span class="mono-text">archive/</span> arrive archived.</small>
      </div>
      <button class="btn" type="button" onclick={() => folderInput?.click()}>Choose folder</button>
      <input bind:this={folderInput} type="file" hidden webkitdirectory multiple onchange={picked} />
    </div>
  {/if}

  {#if name !== ''}
    <div class="h4">
      {name} <b>{count(docs.length, 'document')}{skipped.length > 0 ? ` · ${skipped.length} skipped` : ''}</b>
    </div>

    {#if docs.length === 0}
      <div class="empty">No <span class="mono-text">&lt;slug&gt;.md</span> or <span class="mono-text">&lt;slug&gt;.html</span> files in it.</div>
    {:else}
      {#if result === null}
        <div class="panel on-s1">
          <Toggle
            checked={replace}
            title="Overwrite what was changed here"
            hint="Off, a document edited or deleted in share since it was last imported is left alone. On, the folder's copy replaces it; the old one stays in its history."
            onchange={setReplace}
          />
        </div>
      {/if}

      {#if progress}
        <div class="banner" role="status">{progress.what} {progress.done} of {progress.total}…</div>
      {:else if shown}
        <div class="banner {result ? (result.some((o) => o.result === 'failed') ? 'crit' : 'ok') : ''}" role="status">
          {result ? 'Imported' : 'This would be'}: {tally(shown)}.
        </div>
      {/if}

      {#if shown && notable.length > 0}
        <ul class="files outcomes">
          {#each showAll ? notable : notable.slice(0, LISTED) as o (o.slug)}
            <li class:bad={o.result === 'failed'}>
              <span class="path">{o.slug}</span>
              {#if o.note}<span class="note" class:crit={o.result === 'failed'}>{o.note}</span>{/if}
              <span class="size">{o.result === 'changed_here' || o.result === 'deleted_here' ? 'left alone' : o.result}</span>
            </li>
          {/each}
        </ul>
        {#if notable.length > LISTED && !showAll}
          <button class="lnk more" type="button" onclick={() => (showAll = true)}>Show all {notable.length}</button>
        {/if}
      {/if}
    {/if}

    {#if skipped.length > 0}
      <ul class="files">
        {#each skipped as line (line)}
          <li class="skipped"><span class="path">{line.split(': ')[0]}</span><span class="size">{line.split(': ').slice(1).join(': ')}</span></li>
        {/each}
      </ul>
    {/if}

    <div class="submit">
      {#if result}
        <span class="hint">Run it again with the same folder and only what changed there is taken.</span>
        <button class="btn p" type="button" onclick={() => ondone(`Imported: ${tally(result!)}`)}>Done</button>
      {:else}
        <span class="hint">Nothing is public: an imported document stays private until you publish it.</span>
        <button class="btn p" type="button" disabled={progress !== null || trial === null || toChange === 0} onclick={() => go(false)}>
          {toChange === 0 && trial ? 'Nothing to import' : `Import ${count(toChange, 'document')}`}
        </button>
      {/if}
    </div>
  {/if}
</section>
