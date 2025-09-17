module.exports = {
  apps: [{
    name: 'tomakomai',
    script: 'server.js',
    instances: 1,
    autorestart: true,
    watch: false, // ウォッチモードを無効化（再起動ループ防止）
    max_memory_restart: '100M', // メモリ制限
    restart_delay: 4000, // 再起動遅延
    max_restarts: 10, // 最大再起動回数制限
    min_uptime: '10s', // 最小稼働時間
    env: {
      NODE_ENV: 'production',
      PORT: 3000
    },
    error_file: './logs/err.log',
    out_file: './logs/out.log',
    log_file: './logs/combined.log',
    time: true
  }]
};
