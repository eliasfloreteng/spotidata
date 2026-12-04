<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import Chip from '$lib/components/Chip.svelte';
	import Cover from '$lib/components/Cover.svelte';
	import Pager from '$lib/components/Pager.svelte';
	import SpotifyLink from '$lib/components/SpotifyLink.svelte';
	import { num, pct, plainText, relativeTime } from '$lib/utils/format.ts';
	import { withParams } from '$lib/utils/qs.ts';

	let { data, form } = $props();

	const VIEWS = [
		{ key: 'ranked', label: 'Ranked' },
		{ key: 'followed', label: 'Followed' },
		{ key: 'dismissed', label: 'Dismissed' }
	] as const;
	const SOURCES = [
		{ key: 'all', label: 'All' },
		{ key: 'spotify', label: 'Spotify’s' },
		{ key: 'users', label: 'People’s' }
	] as const;
	const SORTS = [
		{ key: 'match', label: 'Best match' },
		{ key: 'share', label: 'Most shared' },
		{ key: 'fresh', label: 'Most new' },
		{ key: 'followers', label: 'Followers' }
	] as const;

	/** A link to this page with one parameter changed (its default drops it). */
	const set = (key: string, value: string | null, fallback: string) =>
		withParams(page.url, { [key]: value === fallback ? null : value, page: null });
	const viewHref = (view: string) => set('view', view, 'ranked');

	const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
	const span = $derived(
		data.fromYear === null && data.toYear === null
			? null
			: data.fromYear === data.toYear
				? `${data.fromYear}`
				: `${data.fromYear ?? 'start'}–${data.toYear ?? 'now'}`
	);

	/** The year picker navigates as soon as it changes. */
	function pickYears(event: Event) {
		const form = (event.currentTarget as HTMLSelectElement).form!;
		form.requestSubmit();
	}
	const nearHref = $derived(
		withParams(page.url, { near: data.includeNearCopies ? null : '1', page: null })
	);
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

<svelte:head><title>Discover playlists · Spotidata</title></svelte:head>

<header class="head">
	<div>
		<p class="crumb faint"><a href="/playlists">Playlists</a> /</p>
		<h1>Discover playlists</h1>
		<p class="muted">
			Spotify's own playlists and other people's that already share a lot with your library and
			still hold music you don't have. Ranked by both: a high share in your library, and enough new
			to be worth following.
		</p>
	</div>
	<div class="run">
		<form method="POST" action="?/refresh" use:enhance>
			<button class="btn" disabled={data.status.running}>
				{data.status.running ? 'Searching…' : 'Refresh'}
			</button>
		</form>
		<span class="faint xs">
			{#if data.status.lastSeenAt}
				Last searched {relativeTime(data.status.lastSeenAt)}
			{:else}
				Never searched yet
			{/if}
			{#if data.status.queued > 0}
				· reading {num(data.status.queued)} playlists
			{/if}
		</span>
	</div>
</header>

{#if !data.canWrite}
	<div class="notice">
		This Spotify authorization cannot follow playlists.
		<a href="/auth/login">Re-authorize</a> to follow from here.
	</div>
{/if}
{#if form && 'error' in form && form.error}
	<div class="notice bad">{form.error}</div>
{/if}

<nav class="bar">
	<div class="seg" role="group" aria-label="View">
		{#each VIEWS as v (v.key)}
			<a href={viewHref(v.key)} class:on={data.view === v.key} aria-current={data.view === v.key ? 'page' : undefined}>
				{v.label}
			</a>
		{/each}
		<a href="/playlists/discover/fresh">Fresh tracks</a>
	</div>
	<div class="seg" role="group" aria-label="Curator">
		{#each SOURCES as v (v.key)}
			<a href={set('source', v.key, 'all')} class:on={data.source === v.key}>{v.label}</a>
		{/each}
	</div>
	{#if data.view === 'ranked'}
		<div class="seg" role="group" aria-label="Sort">
			{#each SORTS as v (v.key)}
				<a href={set('sort', v.key, 'match')} class:on={data.sort === v.key}>{v.label}</a>
			{/each}
		</div>
	{/if}
</nav>
<nav class="bar">
	<!-- A GET form, so the years live in the URL like every other filter. -->
	<form class="years xs" method="GET">
		{#each [...page.url.searchParams].filter(([k]) => !['from', 'to', 'page'].includes(k)) as [k, v] (k)}
			<input type="hidden" name={k} value={v} />
		{/each}
		<span class="faint">Match against your songs added</span>
		<select name="from" aria-label="From year" onchange={pickYears} value={data.fromYear ?? ''}>
			<option value="">from the start</option>
			{#each data.years as y (y)}<option value={y}>from {y}</option>{/each}
		</select>
		<select name="to" aria-label="To year" onchange={pickYears} value={data.toYear ?? ''}>
			<option value="">to now</option>
			{#each data.years as y (y)}<option value={y}>to {y}</option>{/each}
		</select>
		<noscript><button class="ghost">Apply</button></noscript>
	</form>
	{#if data.view === 'ranked'}
		<a class="toggle xs" href={nearHref} class:on={data.includeNearCopies}>
			{data.includeNearCopies ? '✓ ' : ''}Include near-copies of your library
		</a>
	{/if}
</nav>

<section class="card">
	<ul class="list">
		{#each data.rows as p (p.id)}
			<li>
				<a class="cover" href="https://open.spotify.com/playlist/{p.id}" target="_blank" rel="noreferrer">
					<Cover src={p.imageUrl} alt="{p.name} cover" size={72} />
				</a>
				<div class="body">
					<div class="row1">
						<span class="name">{p.name}</span>
						{#if p.spotify}<Chip tone="accent" title="Curated by Spotify, and updated by it">Spotify</Chip>{/if}
						{#if p.followedAt}<Chip tone="good">Followed</Chip>{/if}
						{#if !p.spotify}<span class="faint xs">by {p.ownerName ?? p.ownerId}</span>{/if}
					</div>
					{#if p.description}
						<span class="desc faint">{plainText(p.description)}</span>
					{/if}
					<div class="stats">
						<span
							title="Distinct recordings already in your library (liked or in a playlist of yours){span ? `, first added ${span}` : ''}"
						>
							<b class="num">{num(p.overlap)}</b> in your library{#if span}&nbsp;from {span}{/if}
						</span>
						<span title="Share of the playlist's recordings you already have">
							<b class="num">{pct(p.matched ? p.overlap / p.matched : 0)}</b> of it
						</span>
						<span title="Recordings you don't have yet">
							<b class="num accent">{num(p.fresh)}</b> new to you
						</span>
						<span class="faint">{num(p.tracks)} tracks</span>
						{#if p.followers !== null}
							<span class="faint" title="{num(p.followers)} followers">{compact.format(p.followers)} followers</span>
						{/if}
					</div>
					{#if p.sharedArtists.length}
						<p class="line xs">
							<span class="faint">You share</span>
							{p.sharedArtists.join(', ')}
						</p>
					{/if}
					{#if p.freshTracks.length}
						<p class="line xs">
							<span class="faint">New:</span>
							{#each p.freshTracks as t, i (i)}
								<span class="fresh">{t.title} <span class="faint">– {t.artists.join(', ')}</span></span>{#if i < p.freshTracks.length - 1}<span class="sep faint">·</span>{/if}
							{/each}
						</p>
					{/if}
					{#if p.seeds.length}
						<p class="line xs faint">Found via {p.seeds.slice(0, 4).join(', ')}</p>
					{/if}
				</div>
				<div class="actions">
					<SpotifyLink kind="playlist" id={p.id} compact label="Open {p.name} in Spotify" />
					{#if p.followedAt}
						<form method="POST" action="?/unfollow" use:enhance={track(p.id)}>
							<input type="hidden" name="id" value={p.id} />
							<button class="ghost" disabled={!data.canWrite || busy.has(p.id)}>Unfollow</button>
						</form>
					{:else}
						<form method="POST" action="?/follow" use:enhance={track(p.id)}>
							<input type="hidden" name="id" value={p.id} />
							<button class="ghost primary" disabled={!data.canWrite || busy.has(p.id)}>Follow</button>
						</form>
						{#if p.dismissedAt}
							<form method="POST" action="?/restore" use:enhance={track(p.id)}>
								<input type="hidden" name="id" value={p.id} />
								<button class="ghost" disabled={busy.has(p.id)}>Restore</button>
							</form>
						{:else}
							<form method="POST" action="?/dismiss" use:enhance={track(p.id)}>
								<input type="hidden" name="id" value={p.id} />
								<button class="ghost" disabled={busy.has(p.id)}>Dismiss</button>
							</form>
						{/if}
					{/if}
				</div>
			</li>
		{:else}
			<li class="empty faint">
				{#if data.view === 'followed'}
					Nothing followed from here yet.
				{:else if data.view === 'dismissed'}
					Nothing dismissed.
				{:else if data.status.playlists === 0}
					No playlists found yet. Refresh searches Spotify for playlists built around your top artists
					and the kinds of playlists you make, then reads them in the background.
				{:else}
					Nothing scored yet; {num(data.status.waiting)} playlists are waiting to be read.
				{/if}
			</li>
		{/each}
	</ul>
	<Pager page={data.page} pages={data.pages} total={data.total} pageSize={data.pageSize} unit="playlists" />
</section>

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
	.bar {
		display: flex;
		align-items: center;
		gap: 14px;
		flex-wrap: wrap;
		margin-bottom: 12px;
	}
	.seg {
		display: inline-flex;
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
	.toggle {
		color: var(--text-muted);
	}
	.years {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.years select {
		background: var(--bg-elevated);
		color: var(--text);
		border: 1px solid var(--hairline-strong);
		border-radius: 999px;
		padding: 4px 10px;
		font: inherit;
	}
	.toggle.on {
		color: var(--text);
	}
	.card {
		padding: 6px var(--card-px) var(--card-py);
	}
	.list {
		list-style: none;
		margin: 0 0 6px;
		padding: 0;
	}
	.list li {
		display: flex;
		align-items: flex-start;
		gap: 14px;
		padding: 14px 0;
		border-bottom: 1px solid rgba(255, 255, 255, 0.04);
	}
	.cover {
		flex: none;
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: 4px;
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
		font-size: 0.98rem;
	}
	.desc {
		font-size: 0.8rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.stats {
		display: flex;
		gap: 14px;
		flex-wrap: wrap;
		font-size: 0.82rem;
		color: var(--text-muted);
	}
	.stats b {
		color: var(--text);
		font-weight: 600;
	}
	.stats b.accent {
		color: #c4b5fd;
	}
	.line {
		margin: 0;
		overflow: hidden;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
	}
	.xs {
		font-size: 0.76rem;
	}
	.sep {
		margin: 0 6px;
	}
	.actions {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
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
		min-width: 88px;
	}
	.ghost:hover:not(:disabled) {
		color: var(--text);
	}
	.ghost:disabled {
		opacity: 0.5;
		cursor: default;
	}
	.primary {
		color: #ddd6fe;
		background: var(--accent-soft);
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
	.empty {
		padding: 30px 0;
		justify-content: center;
		text-align: center;
	}
	@media (max-width: 640px) {
		.list li {
			flex-wrap: wrap;
		}
		.cover :global(img),
		.cover :global(.placeholder) {
			width: 56px !important;
			height: 56px !important;
		}
		.actions {
			flex-direction: row;
			width: 100%;
			justify-content: flex-end;
		}
		.run {
			align-items: flex-start;
		}
	}
</style>
