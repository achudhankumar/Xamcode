'use strict';
const assert = require('node:assert/strict');
const N=(l,d)=>({label:l,detail:d});
const mkConcept=(i,uniq)=>({
  title:'Concept '+i, summary:'s'+i, explanation:'e'+i,
  sourceExcerpt:'x'+i, sourcePage:'1', keyPoints:['a','b','c'],
  whyItMatters:'w'+i, analogy:'an'+i,
  explanationLevels:{simple:'s',everyday:'e',advanced:'a'},
  commonTrap:'ct'+i, correctiveTruth:'cu'+i,
  comparison:{firstLabel:'A'+i,secondLabel:'B'+i,takeaway:'t'+i,
    rows:[{aspect:'a',first:'f',second:'s'},{aspect:'b',first:'f',second:'s'},{aspect:'c',first:'f',second:'s'}]},
  originStory:'o'+i, realWorldExamples:[{title:'t'+i,description:'d'+i}],
  workedExample:{scenario:'sc'+i,answer:'an'+i,steps:[{label:'l',action:'a',reasoning:'r'},{label:'l',action:'a',reasoning:'r'}]},
  quickRecall:'q'+i,
  cheatCode:{why:'w'+i,like:'l'+i,wrong:'wr'+i,right:'ri'+i,oneLine:'o'+i,mnemonic:'m'+i,
    see:['s1','s2','s3']},
  visualization:{caption:'c'+i,steps:[
    {title:'t'+i+'a',description:'d',layout:'flow',nodes:[N(uniq+'a1','x'),N(uniq+'a2','x'),N(uniq+'a3','x')]},
    {title:'t'+i+'b',description:'d',layout:'layer',nodes:[N(uniq+'b1','x'),N(uniq+'b2','x'),N(uniq+'b3','x')]}
  ]}
});
const mkQuestion=(qi,ci,uniq)=>({
  question:'Question '+qi+' about '+uniq, options:['o1','o2','o3','o4'],
  answerIndex:qi%4, category:'Concept', difficulty:'medium', conceptIndex:ci,
  hint:'h'+qi, explanation:'why '+qi, optionExplanations:['e1','e2','e3','e4'], eli5:'simple '+qi,
  visual:{caption:'vis '+qi,layout:'flow',steps:[
    {title:'s1',description:'d',nodes:[N(uniq+'q1','x'),N(uniq+'q2','x'),N(uniq+'q3','x')]},
    {title:'s2',description:'d',nodes:[N(uniq+'q1','x'),N(uniq+'q2','x'),N(uniq+'q3','x')]}
  ]}
});

module.exports = function mockGemini(prompt) {
  if(prompt.startsWith('You are the AURA study tutor')){
    assert.match(prompt,/Primary keys/);
    return {stage:'aura',data:{answer:'Primary keys identify tuples.'}};
  }
  assert.match(prompt,/\[PDF PAGE 1\]/);
  if(prompt.startsWith('Build a complete syllabus')){
    assert.match(prompt,/\[PDF PAGE 3\]/);
    return {stage:'outline',data:{title:'Fresh database syllabus',subject:'Databases',summary:'Database fundamentals',
      units:[{title:'Relational Foundations',overview:'Relational database foundations',learningGoals:['Explain relation keys'],
        topics:[{title:'Relational Algebra and Schema Normalization',overview:'Relation keys and constraints',
          sourcePage:'Page 1',sourceNote:'Primary keys uniquely identify tuples.',conceptTitles:['Primary keys']}]}]}};
  }
  assert.doesNotMatch(prompt,/\[PDF PAGE 2\]/);
  if(prompt.includes('ONLY the learning content')){
    return {stage:'lesson',data:{concepts:[{...mkConcept(0,'PK'),title:'Primary keys',
      sourcePage:'Page 1',sourceExcerpt:'Primary keys uniquely identify relation tuples'}]}};
  }
  assert.match(prompt,/flashcards/);
  return {stage:'bank',data:{formulas:[],
    questions:Array.from({length:8},(_,i)=>mkQuestion(i,0,'Primary keys '+i)),
    flashcards:Array.from({length:8},(_,i)=>({front:'Key question '+i,back:'Key answer '+i,conceptIndex:0}))}};
};
