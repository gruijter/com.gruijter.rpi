Monitorea el estado del sistema:  
Temperatura y carga de la GPU y CPU, escalado, uso de memoria, uso del disco, usuarios, ancho de banda de ethernet y wifi, GPIO y más :)

Controla desde Homey:  
Apaga o reinicia el sistema, actualiza el sistema operativo y controla las salidas del GPIO.  

Contenedores de Docker:  
Detén, inicia y reinicia contenedores.  

Ejecuta comandos de CLI:  
Desde un flujo avanzado puedes ejecutar cualquier comando que desees (espero que sepas lo que estás haciendo ;))

Si falta reiniciar, actualizar o Docker:
Las nuevas versiones de Raspberry Pi OS piden una contraseña de administrador. Ejecuta 'sudo raspi-config' en tu RPi, elige System y desactiva 'Admin Password'. En el escritorio lo encuentras en Control Centre, en System. Para Docker, ejecuta 'sudo usermod -aG docker' seguido de tu nombre de usuario. Las funciones aparecen en Homey en menos de una hora. Atención: quien inicie sesión con este usuario podrá controlar toda la RPi.
