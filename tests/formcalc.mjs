// SPDX-License-Identifier: GPL-3.0-or-later
// Checks for the FormCalc interpreter (src/renderer/xfa/formcalc.ts) and the
// picture formats it uses, run straight in Node: `node tests/formcalc.mjs`.

import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkleaf-fc-'));
const outfile = path.join(dir, 'formcalc.mjs');
await build({ entryPoints: [path.join(root, 'src/renderer/xfa/formcalc.ts')], bundle: true, format: 'esm', platform: 'node', outfile, logLevel: 'error' });
const { FormCalc, FormCalcError, parse } = await import(pathToFileURL(outfile).href);
const pictures = await import(pathToFileURL(outfile).href);
fs.rmSync(dir, { recursive: true, force: true });

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) failed++;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A tiny pretend form: values by dotted name, with repeated items as arrays.
 * "Item" → [{Amount: 10}, {Amount: 20}]; "Total" → null.
 */
function fakeForm(values) {
  const calls = [];
  const find = (steps) => {
    let nodes = [values];
    for (const s of steps) {
      if (s.name === '$' || s.name === 'xfa' || s.name === '$form' || s.name === 'form1') continue;
      const next = [];
      for (const n of nodes) {
        const v = n?.[s.name];
        if (v === undefined) continue;
        const list = Array.isArray(v) ? v : [v];
        if (s.index === 'all') next.push(...list);
        else next.push(list[s.index ?? 0]);
      }
      nodes = next;
    }
    return nodes;
  };
  const host = {
    calls,
    get(steps) {
      const nodes = find(steps);
      const plain = (n) => (n && typeof n === 'object' ? n.rawValue ?? null : n ?? null);
      return steps.some((x) => x.index === 'all') ? nodes.map(plain) : plain(nodes[0]);
    },
    set(steps, value) {
      const parent = find(steps.slice(0, -1))[0] ?? values;
      parent[steps.at(-1).name] = value;
    },
    call(steps) {
      calls.push(steps.map((s) => s.name).join('.') + `(${(steps.at(-1).args ?? []).join(',')})`);
      return null;
    },
    exists(steps) { return find(steps).some((n) => n !== undefined); },
    now: () => new Date(2026, 11, 1, 14, 30, 0),
  };
  return host;
}

const run = (src, values = {}) => new FormCalc(fakeForm(values)).run(src);
const throws = (src) => { try { run(src); return false; } catch (e) { return e instanceof FormCalcError; } };

console.log('\nFormCalc: the language');
check('numbers and the usual order of operations', run('1 + 2 * 3 - 4 / 2') === 5);
check('brackets', run('(1 + 2) * 3') === 9);
check('text joins with Concat, not +', run('Concat("Hello", " ", "world")') === 'Hello world' && run('"3" + 4') === 7);
check('"" inside a string is a quote', run('"say ""hi"""') === 'say "hi"');
check('\\u escapes', run('"caf\\u00e9"') === 'café');
check('comments with ; and //', run('1 + 1 ; a comment\n// another\n') === 2);
check('the last expression is the value', run('var a = 5\nvar b = a * 2\nb + 1') === 11);
check('words for operators: and, or, not, eq, lt', run('(1 lt 2) and (2 eq 2) and not (1 > 2)') === 1);
check('& and |', run('(1 & 0) | 1') === 1);
check('null arithmetic: null counts as 0 beside a number', run('null + 5') === 5);
check('null + null stays null', run('null + null') === null);
check('null == null, null <> 0', run('null == null') === 1 && run('null == 0') === 0);
check('text compares as text', run('"apple" < "banana"') === 1 && run('"a" == "a"') === 1);
check('division by zero is an error, not Infinity', throws('1 / 0'));

console.log('\nFormCalc: control flow');
check('if / elseif / else', run('var x = 15\nif (x < 10) then "small" elseif (x < 20) then "medium" else "big" endif') === 'medium');
check('if as a function', run('If(1 > 2, "yes", "no")') === 'no');
check('while', run('var i = 0\nvar s = 0\nwhile (i < 5) do i = i + 1 s = s + i endwhile\ns') === 15);
check('for upto with step', run('var s = 0\nfor i = 1 upto 10 step 3 do s = s + i endfor\ns') === 22);
check('for downto', run('var s = ""\nfor i = 3 downto 1 do s = Concat(s, i) endfor\ns') === '321');
check('foreach over values', run('var s = 0\nforeach v in (1, 2, 3) do s = s + v endfor\ns') === 6);
check('break and continue', run('var s = 0\nfor i = 1 upto 10 do if (i == 3) then continue endif if (i == 6) then break endif s = s + i endfor\ns') === 12);
check('functions of the script\'s own, called before they\'re written', run('Twice(21)\nfunc Twice(n) do n * 2 endfunc') === 42);
check('return', run('func F(n) do if (n > 0) then return "pos" endif "neg" endfunc\nF(3)') === 'pos');
check('do … end blocks', run('do var a = 1 a + 1 end') === 2);
check('an endless loop is stopped, not hung', (() => { const fc = new FormCalc(fakeForm({})); fc.maxSteps = 10000; try { fc.run('while (1) do endwhile'); return false; } catch (e) { return /too long/.test(e.message); } })());
check('a broken script says so', throws('if (1) then 2') && throws('Sum(1,'));

console.log('\nFormCalc: the form');
const order = { Item: [{ Qty: { rawValue: 2 }, Price: { rawValue: 10 } }, { Qty: { rawValue: 3 }, Price: { rawValue: 1.5 } }], Total: { rawValue: null } };
check('Sum over every row with [*]', run('Sum(Item[*].Price)', order) === 11.5);
check('a row by its index', run('Item[1].Qty', order) === 3);
check('assigning a field', (() => { const v = { Total: null }; run('Total = 1 + 2', v); return v.Total === 3; })());
check('Exists', run('Exists(Item[1].Qty)', order) === 1 && run('Exists(Nope)', order) === 0);
check('method calls go to the form', (() => { const host = fakeForm({}); new FormCalc(host).run('xfa.host.messageBox("Hi", "Title")\n_Item.addInstance(1)'); return same(host.calls, ['xfa.host.messageBox(Hi,Title)', '_Item.addInstance(1)']); })());
check('a reference that is also a variable name is the variable', run('var Total = 7\nTotal', order) === 7);

console.log('\nFormCalc: built-in functions');
check('Abs, Ceil, Floor, Round', run('Abs(-2)') === 2 && run('Ceil(1.2)') === 2 && run('Floor(-1.2)') === -2 && run('Round(2.345, 2)') === 2.35 && run('Round(1.005, 2)') === 1.01);
check('Sum, Avg, Count, Max, Min skip empty values', run('Sum(1, null, 2)') === 3 && run('Avg(2, null, 4)') === 3 && run('Count(1, null, "")') === 2 && run('Max(1, 9, 3)') === 9 && run('Min(null)') === null);
check('Mod keeps the sign of the first number', run('Mod(-7, 3)') === -1);
check('Choose, Oneof, Within, HasValue', run('Choose(2, "a", "b")') === 'b' && run('Oneof(3, 1, 2, 3)') === 1 && run('Within(5, 1, 10)') === 1 && run('HasValue("  ")') === 0);
check('At, Left, Right, Len, Substr, Stuff', run('At("abcdef", "cd")') === 3 && run('Left("abcdef", 2)') === 'ab' && run('Right("abcdef", 2)') === 'ef' && run('Len("abc")') === 3 && run('Substr("abcdef", 2, 3)') === 'bcd' && run('Stuff("abcdef", 2, 3, "X")') === 'aXef');
check('Upper, Lower, Ltrim, Rtrim, Replace, Space', run('Upper("ab")') === 'AB' && run('Lower("AB")') === 'ab' && run('Ltrim("  a")') === 'a' && run('Rtrim("a  ")') === 'a' && run('Replace("a-b-c", "-", "+")') === 'a+b+c' && run('Space(3)') === '   ');
check('Str pads to a width', run('Str(3.14159, 8, 2)') === '    3.14' && run('Str(12345, 3)') === '***');
check('WordNum, for cheques', run('WordNum(123.45)') === 'One Hundred Twenty-Three' && run('WordNum(1154.67, 2)') === 'One Thousand One Hundred Fifty-Four Dollars And Sixty-Seven Cents');
check('Encode and Decode', run('Encode("a b&c")') === 'a%20b%26c' && run('Decode("&lt;b&gt;", "html")') === '<b>');
check('Uuid is a fresh id', /^[0-9a-f]{32}$/.test(run('Uuid()')));
check('Get, Post and Put can\'t reach the internet', throws('Get("http://example.com")') && throws('Post("http://example.com", "x")'));
check('Eval runs FormCalc in a string', run('Eval("1 + 2")') === 3);
check('UnitValue converts measurements', Math.abs(run('UnitValue("1in", "cm")') - 2.54) < 1e-9 && run('UnitType("2.5mm")') === 'mm');

console.log('\nFormCalc: dates and times');
check('Date() counts days from 1 Jan 1900', run('Date()') === 46356, String(run('Date()')));
check('Date2Num and Num2Date', run('Date2Num("Mar 15, 1996")') === 35138 && run('Num2Date(35138, "DD/MM/YYYY")') === '15/03/1996');
check('Date2Num with a picture', run('Date2Num("1996-03-15", "YYYY-MM-DD")') === 35138);
check('a date that doesn\'t exist is 0', run('Date2Num("Feb 30, 2001")') === 0);
check('the number of days between two dates', run('Date2Num("2026-12-25", "YYYY-MM-DD") - Date2Num("2026-12-01", "YYYY-MM-DD")') === 24);
check('IsoDate2Num', run('IsoDate2Num("1996-03-15")') === 35138);
check('Num2Date with month and weekday names', run('Num2Date(35138, "EEEE, MMMM D, YYYY")') === 'Friday, March 15, 1996');
check('Time2Num and Num2GMTime', run('Num2GMTime(Time2Num("2:30:05 PM", "h:MM:SS A"), "HH:MM:SS")') === '14:30:05');
check('DateFmt and TimeFmt give the usual styles', run('DateFmt(1)') === 'MMM D, YYYY' && run('TimeFmt(1)') === 'h:MM:SS A');

console.log('\nFormCalc: money');
check('Pmt: a loan\'s monthly payment', Math.abs(run('Pmt(30000, 0.085/12, 12)') - 2616.6) < 0.1);
check('FV and PV', Math.abs(run('FV(100, 0.075/12, 10*12)') - 17793.03) < 0.01 && Math.abs(run('PV(1000, 0.08/12, 5*12)') - 49318.43) < 0.5);
check('NPV', Math.abs(run('NPV(0.15, 100000, 120000, 130000, 140000, 50000)') - 368075.16) < 1);
check('Rate and Term', Math.abs(run('Rate(110, 100, 1)') - 0.1) < 1e-9 && Math.abs(run('Term(475, 0.05, 1500)') - 3) < 0.01);
check('IPmt and PPmt add up to the payments', Math.abs(run('IPmt(30000, 0.085/12, 295.50, 7, 3)') + run('PPmt(30000, 0.085/12, 295.50, 7, 3)') - 3 * 295.5) < 0.01);

console.log('\nPictures');
check('Format with a number picture', run('Format("zzz,zz9.99", 1234.5)') === '  1,234.50'.trim() || run('Format("zzz,zz9.99", 1234.5)') === '1,234.50', JSON.stringify(run('Format("zzz,zz9.99", 1234.5)')));
check('small numbers keep their leading 0 when the picture asks', run('Format("zz9.99", 0.5)') === '0.50' && run('Format("zzz.99", 0.5)') === '.50');
check('dollars and negatives', run('Format("$z,zz9.99", -12.3)') === '-$12.30' && run('Format("z,zz9.99CR", -12.3)') === '12.30CR');
check('too big for the picture shows stars', /^\*+$/.test(run('Format("99", 123)')));
check('Format with a date picture', run('Format("date{DD.MM.YYYY}", 35138)') === '15.03.1996');
// a picture with alternatives and quoted text, as Adobe's sample purchase order has
const taxPicture = "null{'State Tax @ 0.00%'}|'State Tax @ 'z9.99'%'";
check('quoted text in a picture is shown as written', run(`Format("${taxPicture}", 7.5)`) === 'State Tax @ 7.50%', JSON.stringify(run(`Format("${taxPicture}", 7.5)`)));
check('and read back as a number', Number(run(`Parse("${taxPicture}", "State Tax @ 7.50%")`)) === 7.5, JSON.stringify(run(`Parse("${taxPicture}", "State Tax @ 7.50%")`)));
check('a zero{} alternative is used for 0', run(`Format("zero{'nothing'}|num{z9.99}", 0)`) === 'nothing' && run(`Format("zero{'nothing'}|num{z9.99}", 3)`) === '3.00');
check('Format with a text picture', run('Format("text{999-99-9999}", "123456789")') === '123-45-6789');
check('Parse reads a formatted number back', run('Parse("num{$z,zz9.99}", "$1,234.50")') === '1234.5');
check('Parse reads a date back as YYYY-MM-DD', run('Parse("date{DD/MM/YYYY}", "15/03/1996")') === '1996-03-15');
check('Parse rejects text that doesn\'t fit', run('Parse("text{999-99-9999}", "12-345")') === '');
check('the parser takes a real form\'s script', (() => { try { parse('if (HasValue($.rawValue) & Len($.rawValue) <> 9) then\n  xfa.host.messageBox("The UCI must have 9 digits.")\n  $.rawValue = null\nendif'); return true; } catch { return false; } })());
void pictures;

console.log(failed ? `\n${failed} failed.` : '\nAll good.');
process.exit(failed ? 1 : 0);
