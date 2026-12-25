<script lang="ts">
  // Writes an MCP client asked for that wait for the operator: what each
  // would do, and whether to do it. Nothing has changed until one is approved.
  import { Card } from '@tracon/ui/svelte';
  import { explain, share, ShareError, type Item, type PendingWrite } from './lib/api';
  import { count, fromNow } from './lib/format';

  let {
    writes,
    ondone,
    onerror
  }: {
    writes: PendingWrite[];
    /** One was approved (`result` is what it made) or discarded (null). */
    ondone: (write: PendingWrite, result: Item | { deleted: string } | null) => void;
    /** `gone` when the write no longer waits, so the list is out of date. */
    onerror: (message: string, gone: boolean) => void;
  } = $props();

  let busy = $state<string | null>(null);

  async function decide(write: PendingWrite, approve: boolean) {
    busy = write.id;
    try {
      if (approve) ondone(write, await share.approve(write.id));
      else {
        await share.discard(write.id);
        ondone(write, null);
      }
    } catch (e) {
      onerror(explain(e), e instanceof ShareError && (e.code === 'stale' || e.code === 'not_found'));
    } finally {
      busy = null;
    }
  }
</script>

<Card title="Waiting for you" note="An agent asked for these over MCP. Each is dropped after 7 days." tone="wait">
  <span class="sr" role="status">{count(writes.length, 'write')} waiting</span>
  {#each writes as write (write.id)}
    <div class="waiting">
      <div class="what">
        <b>{write.summary}</b>
        <span class="dim">{write.caller} · {fromNow(new Date(write.created_at))}</span>
      </div>
      <details>
        <summary>What it would do</summary>
        <!-- Markdown shown as written: it quotes whatever the agent sent. -->
        <pre>{write.body}</pre>
      </details>
      <div class="foot">
        <span class="spacer"></span>
        <button class="lnk d" type="button" disabled={busy !== null} onclick={() => decide(write, false)}>Discard</button>
        <button class="btn p" type="button" disabled={busy !== null} onclick={() => decide(write, true)}>{busy === write.id ? 'Working…' : 'Approve'}</button>
      </div>
    </div>
  {/each}
</Card>
