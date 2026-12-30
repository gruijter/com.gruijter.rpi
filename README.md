# Raspberry Pi

Monitor and control your RPi.

## Monitor the system status
GPU and CPU temperature, load, scaling, memory usage, disk usage, users, ethernet and wifi bandwidth, GPIO, and more :)

## Control from Homey
Shutdown or reboot the system, update the OS, and control the outputs of the GPIO.

## Docker containers
Stop, start and restart containers

## Run CLI commands
From an advanced flow you can run any command you like (I hope you know what you are doing ;))

## How to setup
In your Raspberry Pi you need to have SSH access enabled. Per default the user 'pi' is used for Homey to login, but you could setup a different user if you want.
In Homey enter the IP address of the Rpi, and supply the username and password.

## If restarting, updating or Docker is missing
New versions of Raspberry Pi OS ask for an admin password. Run `sudo raspi-config` on your RPi, choose System and turn off 'Admin Password'. On the desktop you find it in Control Centre, under System. For Docker, run `sudo usermod -aG docker` followed by your username. The functions appear in Homey within an hour. Note: anyone who logs in as this user can then control the whole RPi.

## Does it work on other Linux hardware?
The app is designed to work with Raspberry Pi hardware and Raspberry OS. Other hardware and Linux distributions might partly work. Just try and find out!

## Homey support forum
https://community.homey.app/t/114652
