@echo off
cd /d C:\Users\Administrator\YelpAutoReview
echo [%date% %time%] cycle start >> data\task.log
node runner\cli.js cycle >> data\task.log 2>&1
echo [%date% %time%] cycle end >> data\task.log
