<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import type { Imported } from '$lib/server/engine/client.ts';

	/**
	 * Files of your own, into the music folder through the engine's imports:
	 * picked or dropped (folders too), sent one at a time as the raw body, so
	 * the engine files each before the next and a bar can follow the upload.
	 */

	type State = 'waiting' | 'sending' | 'filing' | 'added' | 'had' | 'failed';
	interface Item {
		key: number;
		file: File;
		state: State;
		/** How much of it has been sent, 0–1. */
		sent: number;
		/** The folder's file that holds it, once filed. */
		filed?: string;
		error?: string;
	}

	/** What the decks play; the engine checks the contents, this only spares sending a video. */
	const AUDIO = /\.(flac|aiff?|wav|mp3|m4a)$/i;
	const ACCEPT = '.flac,.aif,.aiff,.wav,.mp3,.m4a,audio/flac,audio/aiff,audio/wav,audio/mpeg,audio/mp4';

	let items = $state<Item[]>([]);
	let over = $state(false);
	let next = 0;
	let running = false;

	const busy = $derived(items.some((i) => i.state === 'waiting' || i.state === 'sending' || i.state === 'filing'));
	const finished = $derived(items.filter((i) => i.state === 'added' || i.state === 'had' || i.state === 'failed'));
	const counts = $derived({
		added: items.filter((i) => i.state === 'added').length,
		had: items.filter((i) => i.state === 'had').length,
		failed: items.filter((i) => i.state === 'failed').length
	});

	function add(files: Iterable<File>) {
		for (const file of files) {
			if (file.name.startsWith('.')) continue; // .DS_Store and friends, from a folder
			const audio = AUDIO.test(file.name) || file.type.startsWith('audio/');
			items.push({
				key: next++,
				file,
				state: audio ? 'waiting' : 'failed',
				sent: 0,
				error: audio ? undefined : "Not an audio file the players take (FLAC, AIFF, WAV, MP3, M4A)."
			});
		}
		void run();
	}

	/** Sends what waits, one file at a time, then reads the page again for the Done list. */
	async function run() {
		if (running) return;
		running = true;
		let filed = false;
		try {
			for (let item = items.find((i) => i.state === 'waiting'); item; item = items.find((i) => i.state === 'waiting')) {
				await send(item);
				filed ||= item.state === 'added';
			}
		} finally {
			running = false;
		}
		if (filed) void invalidateAll();
	}

	/**
	 * XHR rather than fetch, for the upload's progress. The engine answers once
	 * the file is filed, so after the last byte the row says so while it works.
	 */
	function send(item: Item): Promise<void> {
		item.state = 'sending';
		return new Promise((resolve) => {
			const xhr = new XMLHttpRequest();
			xhr.open('POST', `/api/downloads/imports?name=${encodeURIComponent(item.file.name)}`);
			xhr.upload.addEventListener('progress', (e) => {
				if (e.lengthComputable) item.sent = e.loaded / e.total;
			});
			xhr.upload.addEventListener('load', () => {
				item.sent = 1;
				item.state = 'filing';
			});
			xhr.addEventListener('load', () => {
				if (xhr.status >= 200 && xhr.status < 300) {
					const imported = JSON.parse(xhr.responseText) as Imported;
					item.state = imported.added ? 'added' : 'had';
					item.filed = imported.file;
				} else {
					item.state = 'failed';
					item.error = reason(xhr.responseText, xhr.status);
				}
				resolve();
			});
			xhr.addEventListener('error', () => {
				item.state = 'failed';
				item.error = 'The upload broke off before the server had it all.';
				resolve();
			});
			xhr.send(item.file);
		});
	}

	/** The engine's refusal is plain text; the route's own is SvelteKit's JSON. */
	function reason(body: string, status: number): string {
		try {
			const message = (JSON.parse(body) as { message?: string }).message;
			if (message) return message;
		} catch {
			if (body.trim()) return body.trim();
		}
		return `It failed (${status}).`;
	}

	/** Every file a drop holds, walking into dropped folders. */
	async function dropped(transfer: DataTransfer): Promise<File[]> {
		const entries = [...transfer.items]
			.map((i) => (i.kind === 'file' ? i.webkitGetAsEntry() : null))
			.filter((e): e is FileSystemEntry => e !== null);
		if (entries.length === 0) return [...transfer.files];
		const files: File[] = [];
		const walk = async (entry: FileSystemEntry): Promise<void> => {
			if (entry.isFile) {
				files.push(await new Promise<File>((ok, no) => (entry as FileSystemFileEntry).file(ok, no)));
			} else if (entry.isDirectory) {
				const reader = (entry as FileSystemDirectoryEntry).createReader();
				// A directory reads in batches until one comes back empty.
				for (;;) {
					const batch = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no));
					if (batch.length === 0) break;
					for (const child of batch) await walk(child);
				}
			}
		};
		for (const entry of entries) await walk(entry);
		return files.sort((a, b) => a.name.localeCompare(b.name));
	}

	async function ondrop(e: DragEvent) {
		e.preventDefault();
		over = false;
		if (e.dataTransfer) add(await dropped(e.dataTransfer));
	}

	function ondragover(e: DragEvent) {
		if (!e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = 'copy';
		over = true;
	}

	const clear = () => (items = items.filter((i) => !finished.includes(i)));
	const size = (bytes: number) =>
		bytes < 1e5 ? `${Math.max(1, Math.round(bytes / 1e3))} kB` : `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
	const LABEL: Record<State, string> = {
		waiting: 'Waiting',
		sending: 'Sending',
		filing: 'Checking and filing',
		added: 'Filed as',
		had: 'Already in the folder as',
		failed: ''
	};
</script>

<svelte:window
	onbeforeunload={(e) => {
		// Leaving stops what is still being sent.
		if (busy) e.preventDefault();
	}}
/>

<section class="card">
	<header class="cardhead">
		<div>
			<h2>Add your own files</h2>
			<p class="faint sub">
				Checked to play on the decks, left out when the folder has the same file or recording (by ISRC), and
				filed like a download, with the tags they carry.
			</p>
		</div>
		{#if finished.length > 0 && !busy}
			<button class="btn small quiet" onclick={clear}>Clear</button>
		{/if}
	</header>

	<label
		class="drop"
		class:over
		ondragover={ondragover}
		ondragleave={() => (over = false)}
		ondrop={ondrop}
	>
		<input
			type="file"
			multiple
			accept={ACCEPT}
			onchange={(e) => {
				add(e.currentTarget.files ?? []);
				e.currentTarget.value = '';
			}}
		/>
		<strong>Drop audio files or folders, or choose files</strong>
		<span class="faint xs">FLAC, AIFF, WAV, MP3 or M4A</span>
	</label>

	{#if items.length > 0}
		{#if finished.length > 0}
			<p class="faint xs tally">
				{#if counts.added}<span class="good">{counts.added} filed</span>{/if}{#if counts.added && (counts.had || counts.failed)}{' · '}{/if}{#if counts.had}{counts.had} already there{/if}{#if counts.had && counts.failed}{' · '}{/if}{#if counts.failed}<span class="error">{counts.failed} couldn't go in</span>{/if}
			</p>
		{/if}
		<ul class="files">
			{#each items as item (item.key)}
				<li>
					<div class="line">
						<span class="name" title={item.file.name}>{item.file.name}</span>
						<span class="faint xs nowrap">{size(item.file.size)}</span>
					</div>
					{#if item.state === 'sending'}
						<span class="meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(item.sent * 100)}>
							<span class="fill" style="width:{item.sent * 100}%"></span>
						</span>
					{:else if item.state === 'filing'}
						<span class="meter" role="progressbar" aria-label="Checking and filing">
							<span class="fill unknown"></span>
						</span>
					{/if}
					<div class="xs state {item.state}">
						{#if item.state === 'failed'}
							{item.error}
						{:else if item.filed}
							{LABEL[item.state]} <span class="mono">{item.filed}</span>
						{:else}
							{LABEL[item.state]}{#if item.state === 'sending'} · {Math.round(item.sent * 100)}%{/if}
						{/if}
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	.card {
		padding: var(--card-py) var(--card-px);
		margin-bottom: var(--gap);
	}
	h2 {
		margin-bottom: 2px;
	}
	.sub {
		font-size: 0.8rem;
		margin: 0;
	}
	.cardhead {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 8px 16px;
		margin-bottom: 12px;
	}
	.btn.small {
		padding: 6px 13px;
		font-size: 0.8rem;
	}
	.btn.quiet {
		color: var(--text-muted);
	}
	.drop {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 4px;
		padding: 22px 16px;
		border: 1px dashed var(--hairline-strong);
		border-radius: var(--radius-sm);
		cursor: pointer;
		text-align: center;
		font-size: 0.86rem;
		transition:
			border-color 0.15s ease,
			background 0.15s ease;
	}
	.drop:hover,
	.drop:focus-within {
		border-color: var(--accent-2);
	}
	.drop.over {
		border-style: solid;
		border-color: var(--accent-2);
		background: rgba(255, 255, 255, 0.03);
	}
	.drop input {
		position: absolute;
		width: 1px;
		height: 1px;
		opacity: 0;
		pointer-events: none;
	}
	.tally {
		margin: 12px 0 0;
	}
	.files {
		list-style: none;
		margin: 8px 0 0;
		padding: 0;
		max-height: 360px;
		overflow-y: auto;
	}
	.files li {
		padding: 7px 0;
		border-top: 1px solid rgba(255, 255, 255, 0.04);
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.files li:first-child {
		border-top: 0;
	}
	.line {
		display: flex;
		justify-content: space-between;
		gap: 10px;
		font-size: 0.85rem;
	}
	.name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.state {
		color: var(--text-muted);
		overflow-wrap: anywhere;
	}
	.state.waiting {
		color: var(--text-faint);
	}
	.state.sending,
	.state.filing {
		color: #c4b5fd;
	}
	.state.added {
		color: var(--good);
	}
	.state.failed,
	.error {
		color: var(--bad);
	}
	.good {
		color: var(--good);
	}
	.mono {
		font-family: var(--mono);
		font-size: 0.92em;
	}
	.xs {
		font-size: 0.75rem;
	}
	.nowrap {
		white-space: nowrap;
	}
	.meter {
		display: flex;
		height: 4px;
		border-radius: 999px;
		background: rgba(255, 255, 255, 0.06);
		overflow: hidden;
	}
	.fill {
		display: block;
		height: 100%;
		background: linear-gradient(90deg, var(--accent), var(--accent-2));
		transition: width 0.2s linear;
	}
	.fill.unknown {
		width: 30%;
		animation: slide 1.4s ease-in-out infinite;
	}
	@keyframes slide {
		from {
			transform: translateX(-100%);
		}
		to {
			transform: translateX(340%);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.fill.unknown {
			animation: none;
			width: 100%;
			opacity: 0.4;
		}
	}
</style>
