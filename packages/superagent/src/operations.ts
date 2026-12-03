/** A failed operation cannot poison later work; callers retain their own result. */
export class Operations {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(action: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(action)
    this.tail = result.catch(() => {})
    return result
  }
  async drain(): Promise<void> {
    await this.tail
  }
}
