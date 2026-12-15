<script lang="ts">
	import type { QuizRound } from '$lib/server/quiz/cover-quiz.ts';

	let { data } = $props();

	// The first round comes with the page; every later one is fetched while
	// the current one is being answered, its covers warmed in the cache.
	let round = $state<QuizRound | null>(data.round);
	let picked = $state<number | null>(null);
	let next: Promise<QuizRound | null> | null = null;
	let loading = $state(false);
	let failed = $state(false);

	let score = $state(0);
	let played = $state(0);
	let streak = $state(0);
	let best = $state(0);

	const revealed = $derived(picked !== null);
	const right = $derived(round !== null && picked === round.answer);

	async function fetchRound(): Promise<QuizRound | null> {
		const res = await fetch('/api/quiz/round');
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const r = (await res.json()) as QuizRound | null;
		for (const c of r?.covers ?? []) new Image().src = c.url;
		return r;
	}

	function prefetch() {
		next = fetchRound();
		next.catch(() => (next = null));
	}

	$effect(() => {
		if (round && !next) prefetch();
	});

	function pick(i: number) {
		if (!round || revealed) return;
		picked = i;
		played++;
		if (i === round.answer) {
			score++;
			streak++;
			best = Math.max(best, streak);
		} else {
			streak = 0;
		}
	}

	async function advance() {
		if (loading) return;
		loading = true;
		failed = false;
		try {
			const r = await (next ?? fetchRound());
			next = null;
			round = r;
			picked = null;
		} catch {
			failed = true;
			next = null;
		} finally {
			loading = false;
		}
	}

	function onkey(e: KeyboardEvent) {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const target = e.target as HTMLElement | null;
		if (target?.closest('input, textarea, select')) return;
		if (!revealed && round && /^[1-4]$/.test(e.key)) {
			const i = Number(e.key) - 1;
			if (i < round.covers.length) {
				e.preventDefault();
				pick(i);
			}
		} else if (revealed && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight')) {
			e.preventDefault();
			void advance();
		}
	}
</script>

<svelte:head><title>Cover quiz · Spotidata</title></svelte:head>
<svelte:window onkeydown={onkey} />

<header class="head">
	<div>
		<h1>Cover quiz</h1>
		<p class="muted">Which cover is your song on? The more you've played it, the more often it comes up.</p>
	</div>
</header>

<div class="quiz">
	<div class="tally" aria-live="polite">
		<span><b>{score}</b> <span class="faint">/ {played}</span></span>
		<span class="sep" aria-hidden="true"></span>
		<span>Streak <b class:hot={streak >= 3}>{streak}</b></span>
		<span class="sep" aria-hidden="true"></span>
		<span>Best <b>{best}</b></span>
	</div>

	{#if round}
		<section class="prompt" aria-live="polite">
			<h2 class="title">{round.title}</h2>
			<p class="artist">{round.artist}</p>
			<p class="faint plays">Played {round.plays} times</p>
		</section>

		<div class="grid" class:revealed>
			{#each round.covers as c, i (round.trackId + c.albumId)}
				{@const isAnswer = i === round.answer}
				<button
					type="button"
					class="cover"
					class:answer={revealed && isAnswer}
					class:wrong={revealed && picked === i && !isAnswer}
					class:dim={revealed && !isAnswer && picked !== i}
					disabled={revealed}
					onclick={() => pick(i)}
					aria-label={revealed ? `${c.name}${c.year ? `, ${c.year}` : ''}` : `Cover ${i + 1}`}
				>
					<img src={c.url} alt="" width="300" height="300" decoding="async" />
					{#if !revealed}<span class="key" aria-hidden="true">{i + 1}</span>{/if}
					{#if revealed}
						<span class="caption">
							<span class="name">{c.name}</span>
							{#if c.year}<span class="year">{c.year}</span>{/if}
						</span>
						{#if isAnswer}<span class="badge good" aria-hidden="true">✓</span>{/if}
						{#if picked === i && !isAnswer}<span class="badge bad" aria-hidden="true">✕</span>{/if}
					{/if}
				</button>
			{/each}
		</div>

		<div class="after">
			{#if revealed}
				<p class="verdict" class:ok={right}>
					{#if right}Right!{:else}It's on <a href="/album/{round.covers[round.answer].albumId}"
							>{round.covers[round.answer].name}</a
						>.{/if}
				</p>
				<div class="actions">
					<a class="btn" href="/track/{round.trackId}">Song</a>
					<button type="button" class="btn btn-primary" onclick={advance} disabled={loading}>
						{loading ? 'Loading…' : 'Next'}
					</button>
				</div>
			{:else}
				<p class="faint hint">Pick a cover.</p>
			{/if}
			{#if failed}<p class="err">Couldn't load the next round. <button type="button" class="link" onclick={advance}>Try again</button></p>{/if}
		</div>
	{:else}
		<section class="card empty">
			<p>No songs to quiz on yet: the quiz needs library songs with at least five completed plays and a cover.</p>
		</section>
	{/if}
</div>

<style>
	.quiz {
		max-width: 480px;
		margin: 0 auto;
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.tally {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 12px;
		font-size: 0.9rem;
		color: var(--text-muted);
		font-variant-numeric: tabular-nums;
	}
	.tally b {
		color: var(--text);
		font-weight: 600;
	}
	.tally b.hot {
		color: var(--accent-3);
	}
	.sep {
		width: 3px;
		height: 3px;
		border-radius: 50%;
		background: var(--text-faint);
	}
	.prompt {
		text-align: center;
		padding: 4px 0 2px;
	}
	.title {
		font-size: clamp(1.3rem, 6vw, 1.7rem);
		line-height: 1.15;
	}
	.artist {
		margin: 4px 0 0;
		font-size: 1.02rem;
		color: var(--text-muted);
	}
	.plays {
		margin: 4px 0 0;
		font-size: 0.8rem;
	}
	.grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 10px;
	}
	.cover {
		position: relative;
		padding: 0;
		border: 0;
		border-radius: 12px;
		overflow: hidden;
		aspect-ratio: 1;
		background: var(--bg-elevated);
		cursor: pointer;
		box-shadow: 0 0 0 1px var(--hairline);
		transition:
			transform 0.12s ease,
			box-shadow 0.15s ease,
			opacity 0.2s ease,
			filter 0.2s ease;
		-webkit-tap-highlight-color: transparent;
	}
	.cover:disabled {
		cursor: default;
	}
	.cover img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	@media (hover: hover) {
		.grid:not(.revealed) .cover:hover {
			transform: translateY(-2px);
			box-shadow:
				0 0 0 2px var(--accent),
				0 10px 30px rgba(0, 0, 0, 0.4);
		}
	}
	.grid:not(.revealed) .cover:active {
		transform: scale(0.98);
	}
	.cover.answer {
		box-shadow: 0 0 0 3px var(--good);
	}
	.cover.wrong {
		box-shadow: 0 0 0 3px var(--bad);
	}
	.cover.dim {
		opacity: 0.45;
		filter: saturate(0.6);
	}
	.key {
		position: absolute;
		top: 8px;
		left: 8px;
		width: 22px;
		height: 22px;
		display: grid;
		place-items: center;
		border-radius: 6px;
		font-size: 0.75rem;
		font-weight: 600;
		color: #fff;
		background: rgba(0, 0, 0, 0.45);
		backdrop-filter: blur(6px);
	}
	@media (pointer: coarse) {
		.key {
			display: none;
		}
	}
	.caption {
		position: absolute;
		inset: auto 0 0 0;
		display: flex;
		flex-direction: column;
		gap: 1px;
		padding: 26px 10px 8px;
		text-align: left;
		color: #fff;
		background: linear-gradient(to top, rgba(0, 0, 0, 0.85), rgba(0, 0, 0, 0));
	}
	.caption .name {
		font-size: 0.82rem;
		font-weight: 600;
		line-height: 1.2;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.caption .year {
		font-size: 0.72rem;
		opacity: 0.75;
	}
	.badge {
		position: absolute;
		top: 8px;
		right: 8px;
		width: 28px;
		height: 28px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		font-weight: 700;
		color: #0a0a0c;
	}
	.badge.good {
		background: var(--good);
	}
	.badge.bad {
		background: var(--bad);
		color: #fff;
	}
	.after {
		min-height: 92px;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 10px;
		text-align: center;
	}
	.verdict {
		margin: 0;
		font-weight: 600;
		color: var(--bad);
	}
	.verdict.ok {
		color: var(--good);
	}
	.verdict a {
		color: var(--text);
		text-decoration: underline;
		text-decoration-color: var(--hairline-strong);
		text-underline-offset: 3px;
	}
	.actions {
		display: flex;
		gap: 10px;
	}
	.actions .btn-primary {
		min-width: 120px;
		justify-content: center;
	}
	.hint {
		margin: 0;
		font-size: 0.85rem;
	}
	.err {
		margin: 0;
		color: var(--bad);
		font-size: 0.9rem;
	}
	.link {
		background: none;
		border: 0;
		padding: 0;
		color: var(--text);
		text-decoration: underline;
		cursor: pointer;
		font: inherit;
	}
	.empty {
		padding: var(--card-py) var(--card-px);
	}
</style>
