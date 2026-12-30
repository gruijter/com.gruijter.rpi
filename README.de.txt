Überwache den Systemstatus: 
GPU- und CPU-Temperatur, Auslastung, Skalierung, Speicher- und Festplattennutzung, Benutzer, Ethernet- und WLAN-Bandbreite, GPIO und mehr :)

Steuere von Homey aus: 
Fahre das System herunter oder starte es neu, aktualisiere das Betriebssystem und steuere die Ausgänge des GPIO.

Docker-Container: 
Stoppe, starte und starte Container neu.

Führe CLI-Befehle aus: 
Von einem erweiterten Flow aus kannst du jeden beliebigen Befehl ausführen (ich hoffe, du weißt, was du tust ;))

Wenn Neustart, Update oder Docker fehlt:
Neue Versionen von Raspberry Pi OS fragen nach einem Administratorpasswort. Führe auf deinem RPi 'sudo raspi-config' aus, wähle System und schalte 'Admin Password' aus. Auf dem Desktop findest du dies im Control Centre unter System. Führe für Docker 'sudo usermod -aG docker' gefolgt von deinem Benutzernamen aus. Die Funktionen erscheinen innerhalb einer Stunde in Homey. Achtung: Jeder, der sich als dieser Benutzer anmeldet, kann dann den ganzen RPi steuern.
