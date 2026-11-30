'use strict';

const CONCEPTS_PER_BATCH = 4;

function mergeLessonBatches(batches) {
  const result = { ...batches[0], concepts: [], questions: [], flashcards: [], formulas: [] };
  const formulas = new Set();
  for (const batch of batches) {
    const offset = result.concepts.length;
    result.concepts.push(...batch.concepts);
    for (const key of ['questions', 'flashcards']) {
      result[key].push(...(batch[key] || []).map(item => ({ ...item, conceptIndex: item.conceptIndex + offset })));
    }
    for (const formula of batch.formulas || []) {
      const key = JSON.stringify([formula.name, formula.expression]);
      if (!formulas.has(key)) result.formulas.push(formula);
      formulas.add(key);
    }
  }
  const unit = batches[0].units?.[0];
  if (unit) result.units = [{ ...unit, topics: [{ ...unit.topics[0],
    conceptIndices: result.concepts.map((_, index) => index)
  }] }];
  return result;
}

function lessonSourceContext(pages, titles, maxChars = 16000) {
  const label = page => `[PDF PAGE ${page}]\n`;
  const full = pages.map(page => label(page.number) + page.text).join('\n\n');
  if (full.length <= maxChars) return full;
  const terms = [...new Set(titles.flatMap(title => title.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []))];
  const fragments = pages.flatMap(page => Array.from({ length: Math.ceil(page.text.length / 900) }, (_, index) => {
    const content = page.text.slice(index * 900, (index + 1) * 900 + 100);
    const lower = content.toLowerCase();
    const score = terms.reduce((sum, term) => sum + Number(lower.includes(term)), 0);
    return { page: page.number, index, content, score };
  }));
  fragments.sort((a,b) => b.score-a.score || a.page-b.page || a.index-b.index);
  const selected = [];
  let used = 0;
  for (const fragment of fragments) {
    const size = label(fragment.page).length + fragment.content.length + (selected.length ? 2 : 0);
    if (used + size > maxChars) continue;
    selected.push(fragment);
    used += size;
  }
  return selected.sort((a,b) => a.page-b.page || a.index-b.index)
    .map(fragment => label(fragment.page) + fragment.content).join('\n\n');
}

module.exports = { CONCEPTS_PER_BATCH, mergeLessonBatches, lessonSourceContext };
