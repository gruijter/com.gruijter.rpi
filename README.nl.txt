Monitor de systeemstatus:
GPU- en CPU-temperatuur, belasting, schaling, geheugengebruik, schijfgebruik, gebruikers, ethernet- en wifi-bandbreedte, GPIO en meer :)

Besturing vanaf Homey:
Zet het systeem uit of start het opnieuw op, update het besturingssysteem en beheer de uitgangen van de GPIO.

Docker containers:
Stop, start en herstart containers

Voer CLI-commando's uit:
Vanuit een geavanceerde flow kun je elk gewenst commando uitvoeren (ik hoop dat je weet wat je doet ;))

Als herstarten, updaten of Docker ontbreekt:
Nieuwe versies van Raspberry Pi OS vragen om een beheerderswachtwoord. Voer op je RPi 'sudo raspi-config' uit, kies System en zet 'Admin Password' uit. Op het bureaublad vind je dit in Control Centre, onder System. Voer voor Docker 'sudo usermod -aG docker' uit, gevolgd door je gebruikersnaam. De functies verschijnen binnen een uur in Homey. Let op: iedereen die als deze gebruiker inlogt, kan dan de hele RPi beheren.
