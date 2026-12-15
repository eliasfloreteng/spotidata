import { quizRound } from '$lib/server/quiz/cover-quiz.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => ({ round: await quizRound() });
