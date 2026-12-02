import { Module, Global } from '@nestjs/common';
import { ConfigurationService } from './configuration/configuration.service';
import { MapperService } from './mapper/mapper.service';

@Global()
@Module({
  providers: [
    {
      provide: ConfigurationService,
      useFactory: () => new ConfigurationService(process.env),
    },
    MapperService,
  ],
  exports: [ConfigurationService, MapperService],
})
export class SharedModule {}
