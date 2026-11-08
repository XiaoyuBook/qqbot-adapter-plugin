// Read the host's live configuration; never accept a master list from a message.
let hostConfig;
export async function loadHostMasters() {
  try { hostConfig = (await import(new URL('../../../lib/config/config.js', import.meta.url).href)).default; }
  catch { hostConfig = undefined; }
}
export function hostMasterQQ() {
  try {
    const values = hostConfig?.masterQQ;
    return Array.isArray(values) ? values.map(String).filter(value => /^[1-9]\d{4,11}$/.test(value)) : [];
  } catch { return []; }
}
