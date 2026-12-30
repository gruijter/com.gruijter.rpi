시스템 상태 모니터링:
GPU 및 CPU 온도, 부하, 스케일링, 메모리 사용량, 디스크 사용량, 사용자 수, 이더넷 및 와이파이 대역폭, GPIO 등 :)

Homey에서 제어하기:
시스템 종료 또는 재부팅, OS 업데이트, GPIO 출력 제어 가능.

Docker 컨테이너:
컨테이너 중지, 시작 및 재시작

CLI 명령 실행:
고급 흐름에서 원하는 명령을 실행할 수 있습니다 (무슨 일을 하고 있는지 아시길 바래요 ;))

재시작, 업데이트 또는 Docker가 보이지 않는 경우:
새 버전의 Raspberry Pi OS는 관리자 비밀번호를 요구합니다. RPi에서 'sudo raspi-config'를 실행하고 System을 선택한 다음 'Admin Password'를 끄세요. 데스크톱에서는 Control Centre의 System에 있습니다. Docker의 경우 'sudo usermod -aG docker' 뒤에 사용자 이름을 붙여 실행하세요. 기능은 한 시간 안에 Homey에 나타납니다. 주의: 이 사용자로 로그인하는 사람은 누구나 RPi 전체를 제어할 수 있습니다.
