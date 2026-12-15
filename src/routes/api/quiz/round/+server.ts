import { json } from '@sveltejs/kit';
import { quizRound } from '$lib/server/quiz/cover-quiz.ts';
import type { RequestHandler } from './$types';

/** The next cover-quiz round; the page fetches one ahead while you answer. */
export const GET: RequestHandler = async () =>
	json(await quizRound(), { headers: { 'cache-control': 'no-store' } });
