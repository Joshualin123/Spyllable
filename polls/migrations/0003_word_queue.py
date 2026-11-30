from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("polls", "0002_room_turn_index"),
    ]

    operations = [
        migrations.AddField(
            model_name="singlesession",
            name="word_dealt_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="singlesession",
            name="word_queue",
            field=models.JSONField(blank=True, default=list),
        ),
        migrations.AddField(
            model_name="room",
            name="word_dealt_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="room",
            name="word_queue",
            field=models.JSONField(blank=True, default=list),
        ),
    ]
