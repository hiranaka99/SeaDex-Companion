let generation = 0

export function currentGeneration(): number {
  return generation
}
export function bumpGeneration(): number {
  return ++generation
}
