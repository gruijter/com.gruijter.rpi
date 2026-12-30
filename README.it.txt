Monitora lo stato del sistema: temperatura della GPU e CPU, carico, scalabilità, utilizzo della memoria, utilizzo del disco, utenti, larghezza di banda ethernet e wifi, GPIO e altro ancora :)

Controlla da Homey: Spegni o riavvia il sistema, aggiorna il sistema operativo e controlla le uscite del GPIO.

Container Docker: Ferma, avvia e riavvia i container.

Esegui comandi CLI: Da un flusso avanzato puoi eseguire qualsiasi comando tu voglia (spero tu sappia cosa stai facendo ;))

Se mancano riavvio, aggiornamento o Docker:
Le nuove versioni di Raspberry Pi OS chiedono una password di amministratore. Esegui 'sudo raspi-config' sul tuo RPi, scegli System e disattiva 'Admin Password'. Sul desktop lo trovi in Control Centre, sotto System. Per Docker, esegui 'sudo usermod -aG docker' seguito dal tuo nome utente. Le funzioni compaiono in Homey entro un'ora. Attenzione: chiunque acceda con questo utente può controllare l'intero RPi.
