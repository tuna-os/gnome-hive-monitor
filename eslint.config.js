export default [
    {
        files: ['**/*.js'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
            globals: {
                console: 'readonly',
                TextDecoder: 'readonly',
                TextEncoder: 'readonly',
            },
        },
        rules: {
            'no-const-assign': 'error',
            'no-dupe-args': 'error',
            'no-dupe-class-members': 'error',
            'no-dupe-keys': 'error',
            'no-undef': 'error',
            'no-unreachable': 'error',
            // Ratchet (#145). No function in the extension
            // is over 150 lines today; split one that grows past it.
            'max-lines-per-function': ['error', {max: 150}],
        },
    },
];
