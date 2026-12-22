export interface ServeNodeExecutorSchema {
  portName: string;
  /** Options of the @nx/js:node executor. */
  [option: string]: unknown;
}
