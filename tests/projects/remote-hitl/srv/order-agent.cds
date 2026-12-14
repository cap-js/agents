using { CatalogService } from '../../bookshop/srv/cat-service';

annotate CatalogService with @agent: false @mcp;

@agent.connect: ['CatalogService']
@agent
service OrderAgent {}
