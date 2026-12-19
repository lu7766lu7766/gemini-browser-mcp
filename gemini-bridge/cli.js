#!/usr/bin/env node

const args = process.argv.slice(2);

if (args[0] === 'start') {
  // Start the MCP server
  import('./server.js').catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
} else {
  // ── Setup wizard ──────────────────────────────────────────
  console.log('');
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║        gemini-browser-mcp Setup             ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log('');

  // For now, only Claude Code is supported
  console.log('Which CLI would you like to configure?');
  console.log('');
  console.log('  1. Claude Code  (default)');
  console.log('');
  console.log('  GitHub: https://github.com/Walkoud/gemini-browser-mcp');
  console.log('');
  console.log('→ Configuring Claude Code...');

  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const server = fileURLToPath(new URL('./server.js', import.meta.url));

  try {
    execFileSync(
      'claude', ['mcp', 'add', 'gemini-browser-mcp', '--', process.execPath, server],
      { stdio: 'inherit', timeout: 30000 }
    );

    console.log('');
    console.log('  ✓ Claude Code configured successfully!');
    console.log('');
    console.log('  Next steps:');
    console.log('    1. Use the chrome-extension folder from this same checkout.');
    console.log('    2. Load it in Chrome at chrome://extensions/ (as unpacked)');
    console.log('    3. Sign in to https://gemini.google.com or https://muse.ai');
    console.log('    4. Restart Claude Code');
    console.log('');
  } catch (err) {
    console.error('');
    console.error('  ✗ Failed to configure Claude Code automatically.');
    console.error('    Make sure Claude Code is installed, or run manually:');
    console.error('');
    console.error(`    claude mcp add gemini-browser-mcp -- node "${server}"`);
    console.error('');
    console.error('    Load chrome-extension from this checkout.');
    console.error('');
  }
}
