import { registerHooks } from 'node:module';

registerHooks({resolve(specifier, context, next) {
  if (!specifier.startsWith('.') || /\.[cm]?[jt]s$/.test(specifier)) return next(specifier,context);
  return next(specifier+'.ts',context);
}});
const command=process.argv[2];
if (!['bootstrap','domain','profile','member','token','webhook'].includes(command)) {
  console.error('Choose bootstrap, domain, profile, member, token or webhook.');
  process.exitCode=1;
} else {
  try {
    const {main}=await import('./'+command+'.ts');
    await main(process.argv.slice(3));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Operation failed');
    process.exitCode=1;
  }
}
