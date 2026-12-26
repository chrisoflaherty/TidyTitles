/**
 * The user's answers to "which one is it?", kept so that a fetch after an
 * interruption (canceled, failed for some files, another list or setting)
 * does not ask the same questions again. Only in memory, until the rename.
 * The controller decides when to forget them; watch folders' automatic
 * renames never see them.
 */

import type { PlannedMediaFile, SelectableOption, SelectionResult, Settings } from "@tidytitles/core";

interface Answer {
  /** The file the question was asked for. */
  fileId: number | undefined;
  result: SelectionResult;
  /** What was chosen (see `choiceOf`); undefined when the file was skipped. */
  choice: string | undefined;
}

/**
 * Names a match the way a question offers it: an episode's show, and a
 * track's album, because one answer decides for the whole album.
 */
export function choiceOf(match: SelectableOption | PlannedMediaFile["matchedMetadata"]): string | undefined {
  if (!match) return undefined;
  if (match.kind === "episode") return choiceOf(match.show);
  if (match.kind === "track" && match.album) return `album:${match.album.artist.name}:${match.album.title}`;
  return `${match.kind}:${match.id}`;
}

export class AnswerMemory {
  /** In the order they were given. */
  private readonly answers = new Map<string, Answer>();

  /**
   * A question is the same only when every candidate is the same in every
   * detail (their provider included) and was looked up in the same language
   * and episode order.
   */
  static question(options: readonly SelectableOption[], { metadata, tv }: Settings): string {
    return JSON.stringify([metadata.language, tv.episodeOrder, options]);
  }

  get size(): number {
    return this.answers.size;
  }

  recall(question: string): { result: SelectionResult } | undefined {
    return this.answers.get(question);
  }

  remember(question: string, options: readonly SelectableOption[], result: SelectionResult, fileId?: number): void {
    this.answers.set(question, { fileId, result, choice: choiceOf(options[result ?? -1]) });
  }

  /** Forget the latest answer: a user who cancels may have just given a wrong one. */
  forgetLast(): void {
    const last = [...this.answers.keys()].at(-1);
    if (last !== undefined) this.answers.delete(last);
  }

  forgetFiles(ids: ReadonlySet<number>): void {
    for (const [question, { fileId }] of this.answers) {
      if (fileId !== undefined && ids.has(fileId)) this.answers.delete(question);
    }
  }

  /** Forget the answers that led to a match the user corrected (undefined: the skips). */
  forgetChoices(choices: ReadonlySet<string | undefined>): void {
    for (const [question, { choice }] of this.answers) {
      if (choices.has(choice)) this.answers.delete(question);
    }
  }

  clear(): void {
    this.answers.clear();
  }
}
