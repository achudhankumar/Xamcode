'use strict';

const text = value => typeof value === 'string' && value.trim().length > 0;

const outlineSchema = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    subject: { type: 'STRING' },
    summary: { type: 'STRING' },
    units: {
      type: 'ARRAY', items: {
        type: 'OBJECT', properties: {
          title: { type: 'STRING' },
          overview: { type: 'STRING' },
          learningGoals: { type: 'ARRAY', items: { type: 'STRING' } },
          topics: { type: 'ARRAY', items: {
            type: 'OBJECT', properties: {
              title: { type: 'STRING' },
              overview: { type: 'STRING' },
              sourcePage: { type: 'STRING' },
              sourceNote: { type: 'STRING' },
              conceptTitles: { type: 'ARRAY', items: { type: 'STRING' } }
            },
            required: ['title', 'overview', 'sourcePage', 'sourceNote', 'conceptTitles']
          } }
        },
        required: ['title', 'overview', 'learningGoals', 'topics']
      }
    }
  },
  required: ['title', 'subject', 'summary', 'units']
};

function validateOutline(outline, limits = {}) {
  const maxUnits = limits.maxUnits || 32;
  const maxTopics = limits.maxTopics || 120;
  if (!outline || !text(outline.title) || !text(outline.subject) || !text(outline.summary) ||
      !Array.isArray(outline.units) || !outline.units.length) return 'The PDF did not produce a readable unit outline.';
  if (outline.units.length > maxUnits) return `The PDF has more than ${maxUnits} detected units; none were discarded. Split the PDF into smaller parts.`;
  let totalTopics = 0;
  let totalConcepts = 0;
  for (const unit of outline.units) {
    if (!text(unit.title) || !text(unit.overview) || !Array.isArray(unit.learningGoals) ||
        !unit.learningGoals.length || !unit.learningGoals.every(text) || !Array.isArray(unit.topics) ||
        !unit.topics.length) return 'A detected unit has incomplete topics or learning goals.';
    const titles = new Set();
    for (const topic of unit.topics) {
      if (!text(topic.title) || !text(topic.overview) || !text(topic.sourcePage) || !text(topic.sourceNote) ||
          !Array.isArray(topic.conceptTitles) || !topic.conceptTitles.length ||
          !topic.conceptTitles.every(text)) {
        return 'A detected topic is missing source information or an explanation.';
      }
      const key = topic.title.trim().toLocaleLowerCase();
      if (titles.has(key)) return `The PDF outline has a duplicate topic in ${unit.title}.`;
      titles.add(key);
      totalTopics++;
      totalConcepts += topic.conceptTitles.length;
      if (new Set(topic.conceptTitles.map(name => name.trim().toLocaleLowerCase())).size !== topic.conceptTitles.length) {
        return `The PDF outline contains duplicate concepts in ${topic.title}.`;
      }
    }
  }
  if (totalConcepts > 360) return 'The PDF contains more than 360 listed learning concepts; none were discarded. Split the PDF into parts.';
  if (totalTopics > maxTopics) return `The PDF has more than ${maxTopics} detected topics; none were discarded. Split the PDF into smaller parts.`;
  return '';
}



function sourceHeadings(text) {
  return text.split('\n').flatMap(line => {
    const match = /^(?:chapter\s+\d+\s*[:.\-]\s*|\d+(?:\.\d+){1,3}\s+)([\p{L}][^\n]{2,119})$/iu.exec(line);
    return match ? [match[1].trim()] : [];
  });
}

function auditOutlineCoverage(pages, outline) {
  const normalize = value => value.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const titles = new Set(outline.units.flatMap(unit => [
    unit.title, ...unit.topics.flatMap(topic => [topic.title, ...topic.conceptTitles])
  ]).flatMap(title => [title, ...sourceHeadings(title)]).map(normalize));
  const headings = pages.flatMap(page => sourceHeadings(page.text)
    .map(title => ({ title, page: page.number })));
  return {
    method: 'numbered-heading-title-match',
    detected: headings.length,
    unmatched: headings.filter(heading => !titles.has(normalize(heading.title))),
    lowTextPages: pages.filter(page => page.text.length < 60).map(page => page.number)
  };
}

function auditTopicSources(pages, outline) {
  const normalize = value => value.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const pageText = pages.map(page => ` ${normalize(page.text)} `);
  const chapters = pages.flatMap(page => page.text.split('\n')
    .filter(line => /^chapter\s+\d+\s*[:.\-]/i.test(line))
    .map(title => ({ title, page: page.number })));
  return outline.units.map(unit => unit.topics.map(topic => {
    const match = /^(?:pages?\s*)?(\d+)(?:\s*[-–]\s*(\d+))?$/i.exec(topic.sourcePage.trim());
    const start = Number(match?.[1]);
    const end = Number(match?.[2] ?? match?.[1]);
    if (!start || start > end || end > pages.length) return { issue: 'invalid-page-reference' };
    const names = [topic.title, ...sourceHeadings(topic.title)].map(normalize).filter(Boolean);
    const matches = text => names.some(name => text.includes(` ${name} `));
    const issue = pageText.slice(start - 1, end).some(matches) ? null
      : pageText.some(matches) ? 'title-found-on-different-page' : 'title-not-confirmed-in-text';
    return { issue, sourceRange: [start, end], chapter: chapters.findLast(chapter => chapter.page <= start)?.title };
  }));
}

// Send every source character in order. Split between pages or lines where
// possible, preserving the physical page on every fragment of a long page.
function outlineContexts(pages, maxChars = 48000, maxBatches = 48) {
  const contexts = [];
  let context = '';
  for (const page of pages) {
    const label = `[PDF PAGE ${page.number}]\n`;
    if (label.length + 4 >= maxChars) throw new RangeError('Outline context limit is too small.');
    let remaining = page.text;
    do {
      const separator = context ? '\n\n' : '';
      if (context && context.length + separator.length + label.length + remaining.length > maxChars) {
        contexts.push(context);
        context = '';
      }
      const size = maxChars - context.length - (context ? 2 : 0) - label.length;
      let cut = Math.min(remaining.length, size);
      if (cut < remaining.length) {
        const line = remaining.lastIndexOf('\n', cut - 1);
        if (line > cut / 2) cut = line + 1;
      }
      context += (context ? '\n\n' : '') + label + remaining.slice(0, cut);
      remaining = remaining.slice(cut);
    } while (remaining.length);
  }
  if (context) contexts.push(context);
  if (contexts.length > maxBatches) {
    throw Object.assign(new Error('The PDF exceeds the syllabus processing budget. Split it into smaller parts.'), { status: 422 });
  }
  return contexts;
}

function mergeOutlines(outlines) {
  if (outlines.length === 1) return outlines[0];
  const units = [];
  const normalize = title => title.trim().toLowerCase();
  for (const outline of outlines) {
    for (const incoming of outline.units) {
      const previous = units.at(-1);
      if (!previous || normalize(previous.title) !== normalize(incoming.title)) {
        units.push(structuredClone(incoming));
        continue;
      }
      previous.learningGoals = [...new Set([...previous.learningGoals, ...incoming.learningGoals])];
      for (const topic of incoming.topics) {
        const existing = previous.topics.find(item => normalize(item.title) === normalize(topic.title));
        if (!existing) {
          previous.topics.push(structuredClone(topic));
          continue;
        }
        const pageRange = value => /^(?:pages?\s*)?(\d+)(?:\s*[-–]\s*(\d+))?$/i.exec(value.trim());
        const a = pageRange(existing.sourcePage);
        const b = pageRange(topic.sourcePage);
        if (a && b) {
          const first = Math.min(Number(a[1]), Number(b[1]));
          const last = Math.max(Number(a[2] || a[1]), Number(b[2] || b[1]));
          existing.sourcePage = first === last ? `Page ${first}` : `Pages ${first}-${last}`;
        } else if (b) existing.sourcePage = topic.sourcePage;
        const known = new Set(existing.conceptTitles.map(normalize));
        for (const title of topic.conceptTitles) {
          if (!known.has(normalize(title))) existing.conceptTitles.push(title);
          known.add(normalize(title));
        }
      }
    }
  }
  return { ...outlines[0], units };
}

module.exports = { outlineSchema, validateOutline, auditOutlineCoverage, auditTopicSources, outlineContexts, mergeOutlines };
