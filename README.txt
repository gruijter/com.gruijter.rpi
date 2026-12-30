Monitor the system status:
GPU and CPU temperature, load, scaling, memory usage, disk usage, users, ethernet and wifi bandwidth, GPIO, and more :)

Control from Homey:
Shutdown or reboot the system, update the OS, and control the outputs of the GPIO.

Docker containers:
Stop, start and restart containers

Run CLI commands:
From an advanced flow you can run any command you like (I hope you know what you are doing ;))

If restarting, updating or Docker is missing:
New versions of Raspberry Pi OS ask for an admin password. Run 'sudo raspi-config' on your RPi, choose System and turn off 'Admin Password'. On the desktop you find it in Control Centre, under System. For Docker, run 'sudo usermod -aG docker' followed by your username. The functions appear in Homey within an hour. Note: anyone who logs in as this user can then control the whole RPi.
