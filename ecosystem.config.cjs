module.exports = {
  apps: [
    {
      name: 'whatsapp-bulk-groups',
      script: 'dist/server.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: '3000'
      }
    }
  ]
}
