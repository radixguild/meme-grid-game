/**
 * Rules the page states in words, checked against the server's own numbers,
 * and the locks the play page keeps while a "Play my rolls" batch is replayed.
 *
 * There is no browser in these tests, so the page is read as source text. That
 * cannot show the page works; it does fail when a number in the text, or one
 * of the locks, is changed or removed without the other side.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CELL_TYPES, GRID_SIZE, OTTERS_PER_BOARD } from "../../../server/src/game/grid";

const root = path.resolve(__dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
/** Source with its comments taken out: what can reach the screen. */
const shown = (file: string) =>
  read(file)
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("rules stated on the page", () => {
  const rules = shown("components/RulesInNumbers.tsx");

  test("the most hits a board takes is the server's: every square at two hits", () => {
    const most = GRID_SIZE * GRID_SIZE * 2;
    assert.ok(rules.includes(`a board takes at most ${most} hits`));
  });

  test("one otter square per board, as the server places them", () => {
    assert.equal(OTTERS_PER_BOARD, 1);
    assert.ok(rules.includes("Every board has exactly one otter square."));
  });

  test("the otter's points and XP on the play page are the server's", () => {
    const play = shown("app/play/page.tsx");
    const { reward, xp } = CELL_TYPES.otter;
    assert.ok(play.includes(`desc="+${reward} pts · +${xp} XP · one per board"`));
    assert.ok(play.includes(`+${xp} XP`));
  });

  test("the rules block and the landing cards do not say win, prize or jackpot", () => {
    for (const file of ["components/RulesInNumbers.tsx", "app/page.tsx"]) {
      assert.doesNotMatch(shown(file), /\b(win|wins|won|winner|winning|prize|prizes|jackpot|jackpots)\b/i, file);
    }
  });

  test("the gift table lists only a coin the server says is funded", () => {
    assert.match(read("components/RulesInNumbers.tsx"), /c\.funded !== true/);
  });
});

describe("locks while a batch is replayed", () => {
  const hook = read("hooks/useGame.tsx");
  const page = read("app/play/page.tsx");

  /** The body of one `const name = useCallback(async (…) => { … }, [deps]);`. */
  const callback = (name: string) => {
    const start = hook.indexOf(`const ${name} = useCallback(`);
    assert.ok(start >= 0, `${name} is a callback in the hook`);
    const end = hook.indexOf("\n  }, [", start);
    return hook.slice(start, end);
  };

  test("no roll, wild card, new board, abandon or refresh starts during a replay", () => {
    for (const name of ["newBoard", "roll", "useWild", "abandonBoard", "refresh", "playMyRolls"]) {
      assert.match(callback(name), /playingRef\.current\) return;/, name);
    }
  });

  test("a failed play re-reads the board from the server and keeps the message", () => {
    assert.match(callback("playMyRolls"), /if \(failed\) await load\(true\);/);
  });

  test("a single action puts the last batch summary away", () => {
    for (const name of ["newBoard", "roll", "useWild", "abandonBoard"]) {
      assert.match(callback(name), /setPlayReport\(null\);/, name);
    }
  });

  test("the play page locks power-ups, the wild card and Abandon while playing", () => {
    assert.match(page, /<PowerUpBar .*locked=\{playing\}/);
    assert.match(page, /onClick=\{abandonBoard\} disabled=\{playing\}/);
    assert.match(page, /onClick=\{\(\) => setWildMode\(!wildMode\)\}\s+disabled=\{playing\}/);
    assert.match(page, /if \(wildMode && !playing\)/);
  });

  test("a locked power-up bar neither buys nor uses", () => {
    const bar = read("components/PowerUpBar.tsx");
    assert.match(bar, /if \(!account \|\| buying \|\| locked\) return;/);
    assert.match(bar, /if \(!account \|\| !boardActive \|\| using \|\| locked\) return;/);
  });

  test("the summary's sound and confetti are for a report that has just landed", () => {
    assert.match(page, /if \(!playReport \|\| !isFresh\(playReport\)\) return;/);
    assert.match(page, /useEffect\(\(\) => \(\) => clearPlayReport\(\), \[clearPlayReport\]\);/);
  });
});
