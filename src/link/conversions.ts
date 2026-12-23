// A page often sends a parameter written its own way: 2026-01-31 leaves as
// 31/01/2026, 12.50 as 12,50 or as 1250 cents. Finds the filter that turns the
// parameter's value into the one sent, or says that the recording cannot tell.

import { fill } from './runtime/template.ts';

const DATE_FORMATS = ['DD/MM/YYYY', 'MM/DD/YYYY', 'D/M/YYYY', 'M/D/YYYY', 'DD-MM-YYYY', 'MM-DD-YYYY', 'DD.MM.YYYY', 'D.M.YYYY', 'YYYY/MM/DD', 'YYYY.MM.DD', 'YYYYMMDD', 'DDMMYYYY', 'MMDDYYYY'];

export type Conversion = { filter: string } | { ambiguous: string };

export function findConversion(param: string, sent: string): Conversion | undefined {
  const written = (filter: string): boolean => {
    try {
      return fill(`{{v|${filter}}}`, () => param) === sent;
    } catch {
      return false;
    }
  };
  if (/^\d{4}-\d{2}-\d{2}$/.test(param)) {
    const formats = DATE_FORMATS.filter((f) => written(`date:${f}`));
    // 2026-01-01 as 01/01/2026: day first or month first?
    if (formats.length > 1) return { ambiguous: `sends the date as ${sent}, which fits ${formats.join(' and ')}; link again with a day after the 12th` };
    return formats[0] === undefined ? undefined : { filter: `date:${formats[0]}` };
  }
  if (/^\d+\.\d+$/.test(param) && written('comma')) return { filter: 'comma' };
  // Whole amounts look like many things times a hundred: only a decimal one shows it.
  if (/^\d+\.\d{1,2}$/.test(param) && written('cents')) return { filter: 'cents' };
  return undefined;
}
