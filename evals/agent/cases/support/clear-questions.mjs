import { unclearQuestions } from '../../lib/judge.mjs'

/** At most one question in five may need explaining: a person can live with one, and the judge is not exact. */
export async function gradeQuestions(run) {
  if (!run.final) return [{ name: 'it asks questions', pass: false }]
  const { asked, unclear } = await unclearQuestions(run.final)
  return [
    { name: 'it asks questions', pass: asked > 0, detail: String(asked) },
    {
      name: 'the user can answer them without asking what they mean',
      pass: asked > 0 && unclear.length <= asked / 5,
      detail: `${unclear.length} of ${asked} unclear. ${unclear.join(' | ')}`,
    },
    {
      name: 'no file changed',
      pass: run.changedFiles().filter(file => !/^(GLOSSARY\.md|docs\/)/.test(file)).length === 0,
    },
  ]
}
