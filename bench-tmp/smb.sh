export DEBIAN_FRONTEND=noninteractive; sudo apt-get update -q >/dev/null 2>&1; sudo apt-get install -y -q samba cifs-utils >/dev/null 2>&1; sudo modprobe cifs; sudo modprobe sch_netem
sudo mkdir -p /srv/share /mnt/smb; sudo chown $(id -u) /srv/share; for n in 200 1000 5000; do node bench-tmp/tree.mjs /srv/share/t$n $n; done
printf '[global]\nserver min protocol = SMB3\nmap to guest = Bad User\n[share]\npath=/srv/share\nread only=no\nguest ok=yes\nforce user=%s\n' "$(id -un)" | sudo tee /etc/samba/smb.conf >/dev/null; sudo systemctl restart smbd; sudo mount -t cifs //127.0.0.1/share /mnt/smb -o guest,vers=3.1.1,uid=$(id -u) || exit 1
sudo tc qdisc add dev lo root netem delay 1ms; ping -c 3 -q 127.0.0.1 | tail -1
