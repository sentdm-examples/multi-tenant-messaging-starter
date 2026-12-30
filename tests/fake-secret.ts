/** A webhook signing secret in the Sent form, built at run time so no `whsec_` literal sits in the source. */
export function fakeWhsec(label: string): string {
  return `whsec_${Buffer.from(label).toString('base64')}`;
}
