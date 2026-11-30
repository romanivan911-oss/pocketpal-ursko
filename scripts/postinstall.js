// Замена scripts/postinstall.sh: под Windows bash из PATH оказывается WSL без
// дистрибутива, поэтому postinstall молча не выполнялся и патчи не накладывались.
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');

const headersDir = path.join(
  'node_modules',
  'llama.rn',
  'third_party',
  'OpenCL-Headers',
);

if (fs.existsSync(headersDir)) {
  console.log('OpenCL headers already present.');
} else {
  console.log('Cloning OpenCL headers for llama.rn build from source...');
  fs.mkdirSync(path.dirname(headersDir), {recursive: true});
  execFileSync(
    'git',
    [
      'clone',
      '--depth',
      '1',
      'https://github.com/KhronosGroup/OpenCL-Headers.git',
      headersDir,
    ],
    {stdio: 'inherit'},
  );
  console.log('OpenCL headers cloned successfully.');
}