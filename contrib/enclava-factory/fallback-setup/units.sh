set -euo pipefail
U=/home/factory-user/.config/systemd/user
cat > $U/omp-auth-broker-factory.service <<'EOF'
[Unit]
Description=omp auth-broker for Enclava factory Pi fallback (loopback 127.0.0.1:18080)
After=network.target

[Service]
ExecStart=/home/factory-user/.local/bin/omp auth-broker serve --bind=127.0.0.1:18080
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
cat > $U/omp-auth-gateway-factory.service <<'EOF'
[Unit]
Description=omp auth-gateway for Enclava factory Pi fallback (loopback 127.0.0.1:18081)
After=omp-auth-broker-factory.service
Requires=omp-auth-broker-factory.service

[Service]
Environment=OMP_AUTH_BROKER_URL=http://127.0.0.1:18080
ExecStart=/home/factory-user/.local/bin/omp auth-gateway serve --bind=127.0.0.1:18081
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
chmod 644 $U/omp-auth-broker-factory.service $U/omp-auth-gateway-factory.service
# stop the manually started probe processes (started by coo at 08:51)
for p in $(pgrep -f "omp auth-gateway serve --bind=127.0.0.1:18081"); do kill $p; done
for p in $(pgrep -f "omp auth-broker serve --bind=127.0.0.1:18080"); do kill $p; done
sleep 2
systemctl --user daemon-reload
systemctl --user enable --now omp-auth-broker-factory.service
sleep 3
systemctl --user enable --now omp-auth-gateway-factory.service
sleep 4
systemctl --user --no-pager --lines=3 status omp-auth-broker-factory.service omp-auth-gateway-factory.service | grep -E "service|Active|Main PID"
TOK=$(cat /home/factory-user/.omp/auth-gateway.token)
curl -s -o /dev/null -w "models_http=%{http_code}\n" -H "Authorization: Bearer $TOK" http://127.0.0.1:18081/v1/models
