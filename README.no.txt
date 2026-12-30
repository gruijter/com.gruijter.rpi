Overvåk systemstatusen:
GPU- og CPU-temperatur, belastning, skalering, minnebruk, diskbruk, brukere, ethernet- og wifi-båndbredde, GPIO, og mer :)

Kontroller fra Homey:
Slå av eller start systemet på nytt, oppdater operativsystemet, og kontroller utgangene til GPIO.

Docker-containere:
Stopp, start og restart containere.

Kjør CLI-kommandoer:
Fra et avansert flyt kan du kjøre hva som helst av kommandoer (jeg håper du vet hva du gjør ;))

Hvis omstart, oppdatering eller Docker mangler:
Nye versjoner av Raspberry Pi OS ber om et administratorpassord. Kjør 'sudo raspi-config' på RPi-en, velg System og slå av 'Admin Password'. På skrivebordet finner du det i Control Centre, under System. For Docker kjører du 'sudo usermod -aG docker' etterfulgt av brukernavnet ditt. Funksjonene vises i Homey innen en time. Merk: alle som logger inn som denne brukeren, kan da styre hele RPi-en.
