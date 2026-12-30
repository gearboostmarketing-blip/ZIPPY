#!/bin/bash
# Paste this whole file into DigitalOcean: Create Droplet > Advanced options > Add initialization scripts.
# The web address ZIPPY will live at. Only change this if you want a different one.
ADDRESS="zippy.gearboostmarketing.com"

set -euxo pipefail; exec > /var/log/zippy-setup.log 2>&1
export DEBIAN_FRONTEND=noninteractive
# a login called "jared", like the SEO server; it uses the SSH key you picked, and root can't sign in from outside
id jared || adduser --disabled-password --gecos "" jared; usermod -aG sudo jared; echo 'jared ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/jared; chmod 440 /etc/sudoers.d/jared
test -s /root/.ssh/authorized_keys; install -d -m 700 -o jared -g jared /home/jared/.ssh; install -m 600 -o jared -g jared /root/.ssh/authorized_keys /home/jared/.ssh/authorized_keys
printf 'PermitRootLogin no\nPasswordAuthentication no\n' > /etc/ssh/sshd_config.d/00-zippy.conf; systemctl restart ssh
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab
apt-get update; apt-get -y upgrade; apt-get install -y docker.io docker-compose-v2 git ufw fail2ban unattended-upgrades openssl curl
systemctl enable --now docker fail2ban; usermod -aG docker jared
ufw allow OpenSSH; ufw allow 80/tcp; ufw allow 443; ufw --force enable
git clone --branch one-app https://github.com/gearboostmarketing-blip/ZIPPY.git /opt/zippy; chown -R jared:jared /opt/zippy
sudo -u jared -H bash -c "cd /opt/zippy && ./server/zippy.sh setup '$ADDRESS'"
echo "ZIPPY SETUP FINISHED"
