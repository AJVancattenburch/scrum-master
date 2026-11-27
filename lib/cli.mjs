// Shared CLI plumbing so every bin's usage error exits 2 and every caught error prints its
// cause the same way, instead of each bin growing its own copy (I-2).
export function usage(text) {
  console.error(text);
  process.exit(2);
}

// A flag's value must be present and not itself another flag; otherwise it's a usage error,
// never a silent fallback to some other default (the globals forbid that fallback).
export function flag(args, name, usageText) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) usage(usageText);
  return value;
}

export function printError(err) {
  console.error(err.cause ? `${err.message}\n  cause: ${err.cause.message}` : err.message);
}
