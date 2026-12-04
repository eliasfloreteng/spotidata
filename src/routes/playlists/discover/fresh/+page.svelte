<script lang="ts">
	import { enhance } from '$app/forms';
	import Chip from '$lib/components/Chip.svelte';
	import Cover from '$lib/components/Cover.svelte';
	import SpotifyLink from '$lib/components/SpotifyLink.svelte';
	import { num, relativeTime } from '$lib/utils/format.ts';

	let { data, form } = $props();

	const VIEWS = [
		{ href: '/playlists/discover', label: 'Ranked' },
		{ href: '/playlists/discover?view=followed', label: 'Followed' },
		{ href: '/playlists/discover?view=dismissed', label: 'Dismissed' }
	] as const;

	const weekLabel = (week: string) =>
		new Date(`${week}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

	/** What "Add to playlist" would send: not skipped, not sent, not liked or saved since. */
	const pending = $derived(data.songs.filter((s) => !s.skipped && !s.sent && !s.inLibrary && !s.liked).length);
	const isCurrent = $derived(data.batch !== null && data.batch.week === data.batches[0]?.week);

	/** Rows with a pending form, so their buttons don't take a second press. */
	let busy = $state(new Set<string>());
	const track = (id: string) => () => {
		busy = new Set(busy).add(id);
		return async ({ update }: { update: () => Promise<void> }) => {
			await update();
			const next = new Set(busy);
			next.delete(id);
			busy = next;
		};
	};
</script>

<svelte:head><title>Fresh tracks · Spotidata</title></svelte:head>

<header class="head">
	<div>
		<p class="crumb faint"><a href="/playlists">Playlists</a> / <a href="/playlists/discover">Discover</a> /</p>
		<h1>Fresh tracks</h1>
		<p class="muted">
			Songs you don't have yet, from the {data.topPlaylists} discovered playlists most like what you
			saved in the last two years. A song several of them carry ranks first. {data.batchSize} a week:
			skip what you don't want, then add the rest to a playlist.
		</p>
	</div>
	{#if data.batch}
		<div class="run">
			<form method="POST" action="?/send" use:enhance={track('send')}>
				<input type="hidden" name="week" value={data.batch.week} />
				<button class="btn" disabled={!data.canWrite || pending === 0 || busy.has('send')}>
					{busy.has('send') ? 'Adding…' : pending > 0 ? `Add ${num(pending)} to playlist` : 'Nothing to add'}
				</button>
			</form>
			<span class="faint xs">
				{#if data.batch.playlistId}
					Goes to
					<a href="https://open.spotify.com/playlist/{data.batch.playlistId}" target="_blank" rel="noreferrer">Discover · Fresh</a>
					{#if data.batch.sentAt}· sent {relativeTime(data.batch.sentAt)}{/if}
				{:else}
					Makes a private playlist, Discover · Fresh
				{/if}
			</span>
		</div>
	{/if}
</header>

{#if !data.canWrite}
	<div class="notice">
		This Spotify authorization cannot modify playlists.
		<a href="/auth/login">Re-authorize</a> to add the batch from here.
	</div>
{/if}
{#if form && 'error' in form && form.error}
	<div class="notice bad">{form.error}</div>
{/if}
{#if form && 'sent' in form && form.sent}
	<div class="notice good">
		{form.sent.created ? 'Made Discover · Fresh and added' : 'Added'}
		{num(form.sent.added)} song{form.sent.added === 1 ? '' : 's'}{#if form.sent.already}&nbsp;({num(form.sent.already)} were already there){/if}.
		<a href="https://open.spotify.com/playlist/{form.sent.playlistId}" target="_blank" rel="noreferrer">Open it</a>
	</div>
{/if}

<nav class="bar">
	<div class="seg" role="group" aria-label="View">
		{#each VIEWS as v (v.href)}<a href={v.href}>{v.label}</a>{/each}
		<a href="/playlists/discover/fresh" class="on" aria-current="page">Fresh tracks</a>
	</div>
	{#if data.batches.length > 1}
		<div class="seg" role="group" aria-label="Week">
			{#each data.batches.slice(0, 8) as b, i (b.week)}
				<a href={i === 0 ? '?' : `?week=${b.week}`} class:on={data.batch?.week === b.week}>
					{i === 0 ? 'This week' : weekLabel(b.week)}
				</a>
			{/each}
		</div>
	{/if}
</nav>

<p class="summary xs faint">
	{num(data.status.ranked)} new songs across {num(data.status.playlists)} playlists ·
	{num(data.status.shared)} in two or more of them · {num(data.status.waiting)} not offered yet
</p>

<section class="card">
	{#if data.batch}
		<h2 class="xs faint">
			{isCurrent ? 'This week' : `Week of ${weekLabel(data.batch.week)}`} ·
			{num(data.batch.songs)} songs{#if data.batch.skipped}, {num(data.batch.skipped)} skipped{/if}{#if data.batch.sent}, {num(data.batch.sent)} sent{/if}
		</h2>
	{/if}
	<ol class="list">
		{#each data.songs as s, i (s.trackId)}
			<li class:dim={s.skipped}>
				<span class="n faint num">{i + 1}</span>
				<Cover src={s.cover} alt="" size={44} />
				<div class="body">
					<div class="row1">
						<span class="name">{s.title}</span>
						{#if s.inLibrary}<Chip tone="good" title="Saved or in a playlist of yours since it was offered">In library</Chip>{/if}
						{#if s.liked && !s.inLibrary}<Chip tone="good" title="Liked in Sortify; in the library after the next sync">Liked</Chip>{/if}
						{#if s.sent}<Chip tone="accent">Sent</Chip>{/if}
						{#if s.skipped}<Chip>Skipped</Chip>{/if}
					</div>
					<span class="artists muted">{s.artists.map((a) => a.name).join(', ')}</span>
					<p class="line xs">
						<span class="faint">In {s.carriers} of the top playlists:</span>
						{#each s.playlists as p, j (p.id)}
							<a href="https://open.spotify.com/playlist/{p.id}" target="_blank" rel="noreferrer">{p.name}</a>{#if j < s.playlists.length - 1}<span class="sep faint">·</span>{/if}
						{/each}
					</p>
				</div>
				<div class="actions">
					<SpotifyLink kind="track" id={s.trackId} compact label="Open {s.title} in Spotify" />
					{#if s.skipped}
						<form method="POST" action="?/unskip" use:enhance={track(s.trackId)}>
							<input type="hidden" name="id" value={s.trackId} />
							<button class="ghost" disabled={busy.has(s.trackId)}>Undo</button>
						</form>
					{:else if !s.sent}
						<form method="POST" action="?/skip" use:enhance={track(s.trackId)}>
							<input type="hidden" name="id" value={s.trackId} />
							<button class="ghost" disabled={busy.has(s.trackId)}>Skip</button>
						</form>
					{/if}
				</div>
			</li>
		{:else}
			<li class="empty faint">
				{#if data.status.ranked === 0}
					Nothing ranked yet. The ranking is built from the discovered playlists after every sync.
				{:else}
					No batch yet. The first scoring of each week makes one.
				{/if}
				<form method="POST" action="?/rank" use:enhance>
					<button class="ghost">Rank now</button>
				</form>
			</li>
		{/each}
	</ol>
</section>

{#if isCurrent && data.nextUp.length}
	<section class="card next">
		<h2 class="xs faint">Next up: where next week's batch starts, as the ranking stands now</h2>
		<ol class="list compact">
			{#each data.nextUp as s (s.trackId)}
				<li>
					<div class="body">
						<span>{s.title} <span class="muted">– {s.artists.map((a) => a.name).join(', ')}</span></span>
					</div>
					<span class="faint xs">in {s.carriers}</span>
					<SpotifyLink kind="track" id={s.trackId} compact label="Open {s.title} in Spotify" />
				</li>
			{/each}
		</ol>
	</section>
{/if}

<style>
	.head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 16px;
		margin-bottom: var(--gap);
		flex-wrap: wrap;
	}
	.head p {
		margin: 4px 0 0;
		font-size: 0.86rem;
		max-width: 72ch;
	}
	.head .crumb {
		margin: 0 0 2px;
		font-size: 0.8rem;
	}
	.run {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 6px;
	}
	.notice {
		padding: 10px 16px;
		border-radius: var(--radius-sm);
		margin-bottom: var(--gap);
		font-size: 0.86rem;
		background: rgba(251, 191, 36, 0.1);
		border: 1px solid rgba(251, 191, 36, 0.3);
	}
	.notice.bad {
		background: rgba(244, 63, 94, 0.12);
		border-color: rgba(244, 63, 94, 0.32);
	}
	.notice.good {
		background: rgba(52, 211, 153, 0.1);
		border-color: rgba(52, 211, 153, 0.3);
	}
	.notice a {
		text-decoration: underline;
	}
	.bar {
		display: flex;
		align-items: center;
		gap: 14px;
		flex-wrap: wrap;
		margin-bottom: 12px;
	}
	.seg {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 2px;
		padding: 2px;
		background: var(--bg-elevated);
		border: 1px solid var(--hairline);
		border-radius: 999px;
	}
	.seg a {
		color: var(--text-muted);
		padding: 4px 12px;
		border-radius: 999px;
		font-size: 0.8rem;
	}
	.seg a.on {
		background: var(--accent-soft);
		color: #ddd6fe;
	}
	.summary {
		margin: 0 0 12px;
	}
	.card {
		padding: 6px var(--card-px) var(--card-py);
	}
	.card + .card {
		margin-top: var(--gap);
	}
	h2 {
		margin: 10px 0 2px;
		font-weight: 400;
	}
	.list {
		list-style: none;
		margin: 0 0 6px;
		padding: 0;
	}
	.list li {
		display: flex;
		align-items: flex-start;
		gap: 12px;
		padding: 12px 0;
		border-bottom: 1px solid rgba(255, 255, 255, 0.04);
	}
	.list li.dim .body {
		opacity: 0.45;
	}
	.list.compact li {
		align-items: center;
		padding: 7px 0;
		font-size: 0.86rem;
	}
	.n {
		width: 2ch;
		text-align: right;
		font-size: 0.78rem;
		padding-top: 2px;
		flex: none;
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: 3px;
		flex: 1;
		min-width: 0;
	}
	.row1 {
		display: flex;
		align-items: baseline;
		gap: 8px;
		flex-wrap: wrap;
	}
	.name {
		font-size: 0.95rem;
	}
	.artists {
		font-size: 0.84rem;
	}
	.line {
		margin: 0;
		overflow: hidden;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
	}
	.line a {
		color: var(--text-muted);
	}
	.line a:hover {
		color: var(--text);
	}
	.xs {
		font-size: 0.76rem;
	}
	.sep {
		margin: 0 6px;
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 8px;
		flex: none;
	}
	.ghost {
		border-radius: 999px;
		border: 1px solid var(--hairline-strong);
		background: var(--bg-elevated);
		color: var(--text-muted);
		font-family: inherit;
		font-size: 0.8rem;
		padding: 6px 14px;
		cursor: pointer;
		min-width: 72px;
	}
	.ghost:hover:not(:disabled) {
		color: var(--text);
	}
	.ghost:disabled {
		opacity: 0.5;
		cursor: default;
	}
	.empty {
		padding: 30px 0;
		flex-direction: column;
		align-items: center !important;
		text-align: center;
	}
	@media (pointer: coarse) {
		.ghost,
		.seg a {
			min-height: 40px;
			display: inline-flex;
			align-items: center;
			justify-content: center;
		}
	}
	@media (max-width: 640px) {
		.list li {
			flex-wrap: wrap;
		}
		.list:not(.compact) .actions {
			width: 100%;
			justify-content: flex-end;
		}
		.run {
			align-items: flex-start;
		}
	}
</style>
