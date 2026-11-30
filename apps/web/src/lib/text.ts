/** Turns a server code such as NO_LEGAL_CANDIDATE into "no legal candidate". */
export const human = (value: string) => value.toLowerCase().replaceAll('_', ' ');
