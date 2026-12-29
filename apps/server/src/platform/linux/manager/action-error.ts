/** 沒有做的原因：code 給控制面板的程式看，文字給人看。文字裡不放使用者輸入的值。 */
export class ActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
