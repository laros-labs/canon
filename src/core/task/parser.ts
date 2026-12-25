import { makeSpan, type Span } from '../diagnostics.ts';
import { isValidDecisionId } from '../hook.ts';
import { lex } from '../lexer.ts';
import { TaskCursor, parseExpectDiffBlock, parseReproBlock, parseScopeBlock, parseVerifyBlock } from './parser-blocks.ts';
import {
  DEFAULT_EXPECT_DIFF,
  type ReproEntry,
  type TaskContractFile,
  type TaskExpectDiffBlock,
  type TaskMode,
  type TaskParseResult,
  type TaskPhase,
  type TaskScopeBlock,
  type TaskVerifyBlock,
} from './types.ts';

/** Parses a `.task.canon` transition contract source string (`canon task 0.9`, also accepting `0.8`). */
export function parseTaskContract(source: string, file = '.canon/task.canon'): TaskParseResult {
  const lexed = lex(source, file);
  const c = new TaskCursor(lexed.tokens, file);
  for (const d of lexed.diagnostics) c.err(d.span, d.message);

  const canonKw = c.expectText('canon', '"canon task 0.9" header');
  const taskKw = canonKw !== null ? c.expectText('task', '"canon task 0.9" header') : null;
  const majTok = c.peek();
  let major = '0';
  let minor = '9';
  let verSpan = canonKw?.span ?? c.peek().span;
  if (canonKw !== null && taskKw !== null) {
    if (majTok.kind !== 'int') {
      c.err(majTok.span, 'Expected version "0.9" (or "0.8") after "canon task".');
    } else {
      major = majTok.text;
      c.advance();
      if (c.expectText('.', '"." in version 0.9') !== null) {
        const minTok = c.peek();
        if (minTok.kind !== 'int') {
          c.err(minTok.span, 'Expected minor version "9" or "8" in "canon task 0.9" / "canon task 0.8".');
        } else {
          minor = minTok.text;
          c.advance();
          verSpan = makeSpan(canonKw.span.start, minTok.span.end);
          if (major !== '0' || (minor !== '8' && minor !== '9')) {
            c.err(
              verSpan,
              `Unsupported task contract version "canon task ${major}.${minor}"; expected "canon task 0.9" or "canon task 0.8".`,
            );
          }
        }
      }
    }
  }

  const taskDeclKw = c.expectText('task', '"task <bugfix|feature|refactor> "<title>""');
  const modeTok = c.expectWord('task mode (bugfix | feature | refactor)');
  let mode: TaskMode = 'bugfix';
  if (modeTok !== null) {
    if (modeTok.text === 'bugfix' || modeTok.text === 'feature' || modeTok.text === 'refactor') {
      mode = modeTok.text;
    } else {
      c.err(modeTok.span, `Invalid task mode "${modeTok.text}"; expected bugfix, feature, or refactor.`);
    }
  }

  const titleTok = c.expectString('task title');
  const title = titleTok?.value ?? '';
  if (titleTok !== null && title.trim().length === 0) {
    c.err(titleTok.span, 'Task title cannot be empty.');
  }

  const bodyOpen = c.expectText('{');
  const seenKeys = new Set<string>();
  let base = 'origin/main';
  let baseSpan: Span | undefined;
  let phase: TaskPhase | undefined;
  let phaseSpan: Span | undefined;
  let blindSpecReads: boolean | undefined;
  let decision: string | undefined;
  let decisionSpan: Span | undefined;
  let scope: TaskScopeBlock = { allowSpecExplicit: false, allowSpec: [], allowCode: [] };
  let repro: ReproEntry[] = [];
  let reproSpan: Span | undefined;
  let hasReproBlock = false;
  let expectDiff: TaskExpectDiffBlock = DEFAULT_EXPECT_DIFF;
  let verify: TaskVerifyBlock = { concurrency: false };

  while (!c.atEof() && c.peek().text !== '}') {
    const keyTok = c.expectWord('task field or block');
    if (keyTok === null) {
      c.recoverToLineOrBrace(c.peek().span.start.line);
      continue;
    }
    if (seenKeys.has(keyTok.text)) c.err(keyTok.span, `Duplicate "${keyTok.text}" in task block.`);
    seenKeys.add(keyTok.text);

    if (keyTok.text === 'base') {
      c.expectText(':');
      const valTok = c.expectString('base git ref');
      if (valTok !== null) {
        base = valTok.value ?? '';
        baseSpan = valTok.span;
        if (base.trim().length === 0) c.err(valTok.span, 'Task "base" git ref cannot be empty.');
      }
    } else if (keyTok.text === 'phase') {
      c.expectText(':');
      const pTok = c.expectWord('task phase (spec | code)');
      if (pTok !== null) {
        phaseSpan = pTok.span;
        if (pTok.text === 'spec' || pTok.text === 'code') {
          phase = pTok.text;
        } else {
          c.err(pTok.span, `Invalid task phase "${pTok.text}"; expected "spec" or "code".`);
        }
      }
    } else if (keyTok.text === 'blind_spec_reads') {
      c.expectText(':');
      const bTok = c.expectWord('boolean (true | false)');
      if (bTok !== null) {
        if (bTok.text === 'true') blindSpecReads = true;
        else if (bTok.text === 'false') blindSpecReads = false;
        else c.err(bTok.span, `Invalid blind_spec_reads "${bTok.text}"; expected true or false.`);
      }
    } else if (keyTok.text === 'decision') {
      c.expectText(':');
      const valTok = c.expectString('decision id');
      if (valTok !== null) {
        decision = valTok.value ?? '';
        decisionSpan = valTok.span;
        if (!isValidDecisionId(decision)) {
          c.err(valTok.span, `Invalid decision ID "${decision}"; expected ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.`);
        }
      }
    } else if (keyTok.text === 'scope') {
      scope = parseScopeBlock(c);
    } else if (keyTok.text === 'repro') {
      hasReproBlock = true;
      const rep = parseReproBlock(c);
      repro = rep.entries;
      reproSpan = rep.span;
    } else if (keyTok.text === 'expect_diff') {
      expectDiff = parseExpectDiffBlock(c);
    } else if (keyTok.text === 'verify') {
      verify = parseVerifyBlock(c);
    } else {
      c.err(keyTok.span, `Unknown field or block "${keyTok.text}" in task contract.`);
      c.recoverToLineOrBrace(keyTok.span.start.line);
    }
  }
  const bodyClose = c.expectText('}');
  if (!c.atEof()) c.err(c.peek().span, `Unexpected trailing token "${c.peek().text}" after task block.`);

  const taskSpan = makeSpan((taskDeclKw ?? canonKw ?? c.peek()).span.start, (bodyClose ?? c.peek()).span.end);
  if (phase !== undefined && mode !== 'feature') {
    c.err(phaseSpan ?? taskSpan, `Task "phase: ${phase}" is only valid in "task feature" contracts.`);
  }
  if (blindSpecReads === true && phase === undefined) {
    c.err(phaseSpan ?? taskSpan, 'Task "blind_spec_reads: true" requires "phase: spec" (two-phase feature task).');
  }
  if (mode === 'bugfix' && repro.length === 0) {
    c.err(reproSpan ?? taskSpan, 'Task mode "bugfix" requires a "repro" block with at least one example.');
  }
  if (mode === 'refactor') {
    if (scope.allowSpec.length > 0) {
      c.err(scope.span ?? taskSpan, 'Task mode "refactor" locks spec semantics to zero diff; scope.allow_spec must be empty.');
    }
    if (hasReproBlock || repro.length > 0) {
      c.err(reproSpan ?? taskSpan, 'Task mode "refactor" cannot declare a "repro" block.');
    }
  }

  if (bodyOpen === null && c.diags.length > 0) return { ast: null, diagnostics: c.diags };
  const ast: TaskContractFile = {
    version: { major, minor, span: verSpan },
    mode,
    ...(phase !== undefined ? { phase } : {}),
    ...(phaseSpan !== undefined ? { phaseSpan } : {}),
    ...(blindSpecReads !== undefined ? { blindSpecReads } : {}),
    title,
    base,
    ...(baseSpan !== undefined ? { baseSpan } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(decisionSpan !== undefined ? { decisionSpan } : {}),
    scope,
    repro,
    ...(reproSpan !== undefined ? { reproSpan } : {}),
    expectDiff,
    verify,
    comments: lexed.comments,
    span: taskSpan,
  };
  return { ast: c.diags.some(d => d.severity === 'error') ? null : ast, diagnostics: c.diags };
}
